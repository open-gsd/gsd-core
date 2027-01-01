#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// GSD Secret Read Guard — PreToolUse hook (Read | Grep | Bash)
//
// Blocks reads of secret files — `.env`, `.env.<suffix>`, `.secrets` — by any
// of the three tools that can put file contents into the conversation: the
// Read tool (file_path), the Grep tool (an explicit path or a glob that
// selects the secret namespace), and Bash (a command whose operands or input
// redirects name a secret file, including inside `$( )`, backticks, `<( )`,
// `bash -c '…'` / `eval "…"` bodies, and `git show <ref>:<path>` shapes).
//
// Why a hook and not permission rules (#4221): since #768 the installer wrote
// three `Read(.env)` / `Read(.env.*)` / `Read(.secrets)` deny rules into
// settings.json. Claude Code 2.1.259 hardened the Bash-side enforcement of
// Read() deny rules so that ANY `cd DIR && cat/grep relative-path` compound
// prompts for approval whenever any Read() deny rule exists — even in `auto`
// permission mode. GSD subagents emit hundreds of those per session. A
// PreToolUse denial is not a permission rule, so it never arms that check,
// and it applies in `auto` and `bypassPermissions` modes alike. The three
// installer-written strings are retired by the same installer change (they
// are filtered out as legacy entries on install and uninstall).
//
// What counts as a secret name (basename match, no path resolution, matched
// case-INSENSITIVELY so `.ENV` / `.Secrets` are caught on the macOS/Windows
// filesystems where they ARE the secret file — the write guard's `/i` stance):
//   .env, .secrets, and .env.<suffix> — EXCEPT .env.example / .env.sample /
//   .env.template / .env.dist, which are the non-secret templates GSD's own
//   phase prompt tells executors to read.
//   Stated cost (#4580): the exemption matches the token's FINAL EXTENSION,
//   not the whole name, so the trusted set is `.env.<anything>.example` /
//   `.sample` / `.template` / `.dist` — an unbounded family, not four fixed
//   names. A real secret named `.env.prod-real-secrets.example` is NOT
//   protected, and renaming any secret to end in one of those four
//   extensions bypasses the guard across Read, Grep and Bash alike. This is
//   the deliberate cost of #4580, which fixed the prior whole-name
//   comparison wrongly refusing committed, secret-free templates like
//   `.env.local.example`.
//   A token containing `:` is also tested on the part after its LAST `:`,
//   so `git show HEAD:.env`, `origin/main:config/.env` and `C:\proj\.env`
//   are caught without git-specific parsing. Leading/interior whitespace is
//   still NOT trimmed: the commit message `fix: .env parsing` yields
//   ` .env parsing`, which is prose, not a name. TRAILING dots and spaces ARE
//   stripped from the basename before classification (`.env.`, `.env..`,
//   `.env `, `.env. ` all normalize to `.env`), because Win32 strips trailing
//   dots and spaces from each path component, so these are aliases for the
//   same on-disk file, not distinct names.
//
// Bash analysis is a two-pass token scan, not a shell:
//   pass 1 tokenizes with quote state (dollar-quoting included, below),
//   comments, redirect operators (with fd digits and `>&N` dups),
//   separators (recording the operator text), `$( )` / `${ cmd; }` (#5518) /
//   backtick / `<( )` / `>( )` spans (recursed as nested commands, depth ≤ 3),
//   and heredocs (one token per body, carrying its `<<` segment). A heredoc
//   body is only ever run as a script when its segment's command is a shell
//   interpreter (below); a DATA heredoc — `cat <<EOF … EOF`, the agent-
//   populated bodies in GSD's own workflows, `git commit -m "$(cat <<'EOF' …
//   EOF)"` — is never operand-checked, so prose mentioning `.env` is safe.
//   pass 2 groups tokens by segment and evaluates each on its own:
//   input redirect targets (`<`, `N<`) are always checked; the command word is
//   located past wrapper prefixes AND their own options (`sudo -u U`,
//   `env -i VAR=x`, `timeout -s KILL 5`, `nice -n 5`, `stdbuf -oL`, `exec`;
//   see WRAPPERS, #5627) and inside an `env -S '…'` string, split by env's own
//   rules (#5514); a closed set of
//   NON-READING commands (test/[/ls/stat/rm/touch/echo/…) exempts that
//   segment's operands — `[ -f .env ]` and `ls .env*` are existence checks
//   GSD's own agents run — while `cp`/`mv`/`ln`/`git` are deliberately NOT
//   exempt (`cp .env x && cat x` launders the name; `git show HEAD:.env`
//   reads). Narrower carve-outs exempt single operand POSITIONS that are
//   names, never contents, and keep checking the rest of the segment: the
//   `--env-file` value under a container runtime (#4639), the pathspecs of
//   `git check-ignore` / `git ls-files` / `git rm --cached`, and the
//   destination of a one-source `cp`/`mv` (#4856). The #4856 carve-outs
//   fail closed: an option they do not list withdraws them from the segment.
//   A git global option the walker does not know also keeps the #5045 `-c`
//   scan running over every later word (see walkGitGlobals).
//   A shell interpreter (bash/sh/zsh/dash/ksh/su, mksh, yash, …) has its script
//   scanned whether it arrives via `-c '…'` (found past `--`, `-x` and other
//   options too), a `<( )` file operand, a heredoc / here-string, or a pipe
//   from a knowable `echo`/`printf` source (`echo cat .env | bash`; printf's
//   format run over its `%s`/`%b`/`%c` arguments, escapes read, and a `cat`
//   or `tee` stage passed through, and any other stage, `head`, `sort`,
//   `grep` …, read fail closed on a mention of a secret name back to the
//   producer) or a bare `cat` printing a heredoc / here-string (`cat <<'EOF'
//   | bash`, `bash <(cat <<< 'cat .env')`, #6182; a `( … )` group's every
//   command); `npx -c`, npm's command-valued config, `pnpm exec -c` and
//   `yarn exec` scripts are scanned; a read-write redirect (`<>`) is a read;
//   `eval` scans its joined operands;
//   `source`/`.` scans a `<( )` operand, and like a shell given `/dev/stdin`,
//   `/dev/fd/N` or `-s`, its heredocs, here-strings and pipe; `dd` reads its
//   `if=` file; and `find … | xargs cat` infers the upstream segment's names as
//   the sub-command's read operands, as `xargs cat <<< .env` does a here-string's
//   words. A command with no rule of its own whose
//   operands name git, a shell, an ssh client, eval, xargs, find, watch, dd or
//   a wrapper is read as launching it from there (`caffeinate git …`, #5492).
//   A `BASH_ENV` or `ENV` assignment naming a secret is a read wherever it
//   is made (#7074); an fd value is a read of the stdin of any command run
//   with `BASH_ENV` (a bash it starts sources it), or a shell run with `ENV` (#6445).
//   The guard does not resolve a `$` or a brace group there, so a value holding
//   one (`BASH_ENV="$HOME/.bashrc"`) may be an fd path and is read as one.
//
// Dollar-quoting (#5255): a command holding `$'…'` or `$"…"`, a run of `$`
// before `{` or `(`, a quote and zsh's arithmetic (`((`, `$[`), or a heredoc tag
// with a quote inside its `${…}`, is scanned under bash's, zsh's and dash's reading
// of it, then the scan as it was before #5255, and denied on any; a `$'…'` word with no
// value to check is denied as `ansi-c-unterminated` / `ansi-c-undecodable`.
// The readings, and what they do not reach, are in "Bash command scan —
// dollar-quoting" below.
//
// Project exemptions (#4432): `hooks.secret_read_exempt` in the root project's
// .planning/config.json lists repo-relative files that stay readable. An entry
// takes effect only for a file that is a regular file on disk AND a regular
// blob (100644/100755) in the commit HEAD names — read from `.git` directly,
// no subprocess, no timer (hooks/lib/git-head-tree.js). Read and Grep honor an
// absolute or cwd-relative path; Bash honors the absolute path only, and only
// when EVERY command on the line is one of cat/head/tail/grep/egrep/fgrep/rg/
// wc/diff/cmp/sort/uniq/cut/nl/od (after wrapper resolution) with no `$( )`/
// backtick/`<( )` body, heredoc or file-writing redirect or option; any other
// command (mv, ln, cp, git, sh, awk, sed, …) withdraws it for the whole line. A Grep
// `glob` is never widened, and a colon-joined word (`HEAD:.env.production`)
// never matches. An unreadable config or repository means no exemption.
//
// Grep globs are judged per brace alternative (never on the whole glob, so
// `{.env.local,zzz.ts}` cannot hide behind a benign sibling): a pure-wildcard
// alternative (`*`, `**`) is allowed — Grep already skips gitignored files,
// so it is equivalent to no glob; any other alternative is denied when its
// literal prefix is a prefix of `.env.`/`.secrets` (`.e*`, `.env*`, `.s*`) or
// when it matches a probe secret name (`*.local`, `*.*`, `*.env*`). More than
// 64 alternatives is denied as `glob-too-complex` (cheap to retry narrower),
// and so is a glob with so many brace groups that expanding them overflows
// the stack.
//
// A Bash word's unquoted brace groups are expanded as bash 5.2 expands them
// (#6142, braceExpand), so `cat {.env,x}`, `cat .e{n,x}v`, `cat {,.env}` and
// `cat .en{v..v}` read `.env`. A command holding such a word is scanned a
// second time with each one replaced by the words it makes, which take its
// place (`grep .env{,}` names `.env` as a file). The first scan, of the words
// as written, is unchanged, so nothing it denied is allowed, and it is how
// dash, which has no brace expansion, reads them. A word that makes more than
// 64 words is judged as written when none of them can name a secret, an
// option or a command (braceCannotNameSecret: `for i in {1..120}`) and it is
// an operand of a command with no positional carve-out (braceWordInPlace), and
// is otherwise denied as `glob-too-complex`. zsh also reads `{c1..c2}` of any
// two characters, quotes removed, as the characters between (zshSequence:
// `cat {-..9}env` reads `.env`), and a bare `-` in a numeric range as 0
// (`{-..10}`), so a command with such a group is scanned a third time, as zsh
// reads it. A group left open where a CR, `<( )` or `>( )` runs into the word
// (`cat {<(true),.env}`), and a brace word that runs into a `(` (an extglob or
// zsh glob, `cat {.env,x}?(y)`), are denied as `brace-word-unreadable`.
//
// Known gap (#6116): an arithmetic opener or `<<` put together from quoted parts of a
// `bash -c` argument gets no second, shift-reading scan.
// Documented gaps (none are followed by this hook, and Claude
// Code's own 2.1.259 Bash-side enforcement does not resolve them either):
//   `$VAR` indirection (`cat "$F"`; only a literal the same command assigns is
//   read, in a file operand or input redirect, #6650). A script held in a variable
//   is not read, also when the same command assigns it (`bash -c "$TEST_CMD"`,
//   `C="cat .env"; bash -c "$C"`, `trap "$C" EXIT`, `watch "$C"`, `ssh h "$C"`).
//   Nor is a reference inside the script of `ssh`, `trap` or `env -S` (`ssh h "cat $x"`, `env -S "cat $x"`).
//   A custom `IFS` is not applied. A value that is a glob is not expanded. Also a gap: a `${VAR}`
//   inside an `env -S` string that is set, `Z=claude env -S '${Z} …'`,
//   `P=.env env -S 'cat ${P}'`: the string is read with each `${VAR}` kept as
//   written and with it empty, as env expands an unset name), shell globs
//   (`cat .e*`), interpreter one-liners (`python -c "open('.env')"`), a piped
//   script from a non-echo source (`cat gen.sh | bash`, `curl … | sh`), or
//   from a producer that computes what it writes (`base64 -d`, `tr`, `rev`,
//   `sed`, `awk`, `perl`), into a shell or `xargs`
//   (#5492), reads inside scripts the agent executes, and `glob: '*'` reaching
//   a NON-gitignored `.env`, and a command another program takes as one
//   string or on stdin rather than as its operands (`tmux new '…'`, `script -c
//   '…'`, `at`, `batch`, `make -f -`). The debugger-spawn check reads the
//   command `xargs` or a `find` action runs (#6147), but none that `watch -x`,
//   another launcher or git runs. Stdin a shell or `source` runs is not
//   followed further (#5492): a `-c` script that itself reads stdin (`bash -c
//   '. /dev/stdin' <<< …`, `bash -c bash <<< …`), a process substitution given
//   as an input redirect (`bash < <(…)`, `source /dev/stdin < <(…)`, `bash
//   /dev/fd/3 3< <(…)`), an fd name relative to a `cd` (`cd /dev && source
//   stdin <<< …`), and an fd path given through `--rcfile` (`bash -i --rcfile
//   /dev/stdin <<< …`). `env -S`
//   strings are
//   split by GNU coreutils env's rules, and also by FreeBSD/macOS env's (a
//   backslash before a blank is that blank) and uutils env's (a
//   backslash-newline removed, a comment ended by a newline), and read as
//   before #5514, skipped as the option's value; any reading's hit denies.
//   Each reading applies one env's rules at every level, so a string that one
//   env splits into a command running a different env (BSD env invoking a
//   uutils env by path) is not read by the mix of the two.
//   Reached through the same gaps and allowed under
//   every reading, so the decoded-value check (#5255) does not cover them:
//   a `${…}` form that is not a default (`${x/y/.env}`, `${x:0:1}.env`,
//   `${x:-${y}.env}`, whose inner expansion is unknown), or a default another
//   command produces (`${x:-$(cat list)}`); a quoted default whose bare name is
//   its own word (`"${x:-update .env docs}"`, also with text around the
//   expansion) is denied as the unquoted one; a word with no whitespace of its
//   own and more than 12 optional defaults (or past 2 MB of variants) is denied
//   outright, one with whitespace (a script, a sentence) gets each default on
//   its own, all and none past that. #5523's readings scan with the plain
//   reading alone, so a command that needs one of them and #5255's reading of a
//   `$'…'` span at once is not reached: `zsh -c $'{cat .env}'` (zsh) and
//   `\r#;cat $'\''; cat .env #'` (bash). The tests pin each as allowed. Nor is
//   a lone `'` after an escaped bracket in zsh's `$[ \[ ' … ]` (#6132), a
//   quoted substitution after an escaped paren or bracket in arithmetic inside
//   an unquoted `${x:-…}`, or what bash 3.2 runs after arithmetic that leaves a
//   `${` open in `((…))` or a `$(` open in `$[ ]` (`(( ${x ))`, `: $[${$(]`).
//   The promise is "no looser than the retired rules on plain commands, without
//   arming the compound-`cd` prompt". Writes to secret files are out of scope
//   (Write/Edit were never gated).
//   Commands over 1 MiB are denied outright (`command-too-large`)
//   rather than scanned partially or waved through, and so is a command
//   whose scan overflows the stack or needs more than eight times that much
//   work (`command-too-complex`), and one with an `env -S` string nested
//   more than MAX_NESTING_DEPTH deep (`split-string-too-deep`), whose command
//   is not read. (#4639 adds one more, by design: the
//   value of `--env-file` under a container runtime is exempt, so the
//   container's own command can print the interpolated environment
//   (`alpine printenv`, `docker compose config`) — the same exposure class
//   as the pre-existing volume-mount gap (`-v .env:/s`); the flag's value
//   itself is a name, never contents. #4856 adds another: the `cp`/`mv`
//   destination exemption can move a link prepared under a non-secret name
//   onto a secret name (`ln -s .env.example l && mv l .env`), so a later
//   edit of `.env` lands in the link target — a write redirection, the
//   out-of-scope write class, not a read. #4432 adds three stated limits to
//   the project exemptions: (1) an agent with Bash can rewrite local git state
//   (force-add + commit, `update-ref`) to make a file committed; the
//   committed-file rule stops the one-step "edit the config, then read" path
//   and is the same class as the interpreter one-liner gap above — a
//   guardrail, not a sandbox. (2) The guard vouches for the path, not for
//   working-tree bytes that differ from HEAD; a content-hash check would block
//   re-reading the template after each edit, the flow the issue asks for.
//   (3) A file inside a git submodule cannot be exempted: the submodule's
//   `.git` is a file the reader does not follow.)
//   Program names and options (#7978): every check reads one name per program
//   (canonicalName: the last path segment, any case, `.exe`; `.cmd` / `.bat`
//   for package runners, container runtimes and `claude`; the `g` names of
//   GNU tools; `bfs` for find). The value of `file -f`, `-m` or `-M` is a read
//   operand. A `sort` exemption holds only with options that write and start
//   nothing. A find action word that joins a protected name's start or end to
//   `{}` is a read. A second xargs takes the piped words as a shell does.
//   After the command as written, the hook judges the text with its printer
//   spans filled (judgeBashCommand), with every check, on what is left of the
//   command's budgets. A printer span is a `$( )` or backtick span of `echo`,
//   `printf`, `true` and `:`, in order. Any other span with an echo or printf
//   becomes the secret name one of their operands names. A printed span gets
//   the verdict of its plain form everywhere, in a message too: a message
//   that is a path to a protected file is refused, printed or typed. All the
//   fills of a command spend one budget of their own, of the size of the
//   scan's; past it the command is `command-too-complex`. There are two fills,
//   each made under one fixed reading. The first follows the quotes, comments
//   and heredocs of the command. The second reads no text before a span: it
//   fills each span that a scan from its own `$(` or backtick closes, also in a
//   quote, a comment or a heredoc, writes the text as an unquoted word, and is
//   judged after the first where the two differ. A span directly after `NAME=`
//   is one word there, with `_` for each character that is not an ASCII letter,
//   a digit or one of `_ . / @ : = , % + -`. So is a span that stands later in
//   such a word, after text, quotes or an expansion. An escaped `\$(` is text
//   in the command where it stands. A shell that gets the text of an unquoted
//   heredoc reads it one escape level later, and so does the guard
//   (heredocTexts). A fill changes
//   no verdict of the command as written; one that cannot finish makes a
//   command that nothing else blocks `command-too-complex`. The words xargs
//   gives fill the options of file, dd, gh and httpie. Not followed: words
//   xargs reads from a file or a program such as `ls`, as options or fields; a
//   span another program writes or changes (`$(cat list)`, `$(basename …)`),
//   also through a heredoc of another program; `${ cmd; }`; a name only
//   variables or escapes spell in an unrendered span; the decompressors `rg -z`
//   starts under an exemption. Also not followed, forms only zsh runs: a zsh
//   group that is only a part of a span body, and, after a quoted expansion
//   that bash and dash reject, what only the first fill could read: a span
//   body, a span after an argument with `=`, or a backtick body that starts on
//   its next line. One form that bash also runs is the one exception to "only
//   zsh": a span in which `case` or `esac` stands as a pattern, as a function
//   name, or with an empty `case … in esac`, or (bash 3.2) a `case` that is not
//   closed, can hide the start of the next argument with `=`. The guard then
//   reads this argument as an assignment.
//   This also holds, for example, for `for i do case …`, for what follows
//   `time --` or `coproc N`, and in dash, which does not know `$'…'` and so
//   pairs those quotes in another way. An assigned word is read back less than
//   200 characters, and not past a newline in quotes. A span with 200 or more
//   characters between `NAME=` and it is refused when it prints a message that
//   names a protected file. Put such a span inside the double quotes.
//   Git (#5045, #5492): scanGitInvocation scans what a git command line runs
//   — the command-valued `-c` keys, the alias it invokes (with the words
//   after it, through other aliases, bounded by alias hops rather than
//   nesting depth), the options and trailing words its subcommand runs, and
//   ext:: URLs — and blocks a config value naming a secret file; ssh's
//   ProxyCommand-style `-o` values are scanned too. Config the command line
//   sets in the environment counts like `-c`: `GIT_CONFIG_KEY_<n>` /
//   `GIT_CONFIG_VALUE_<n>`, `GIT_CONFIG_PARAMETERS`, `--config-env` and the
//   GIT_ENV_CONFIG_KEYS twins (`GIT_EDITOR`, `GIT_SSH_COMMAND`, …), set as a
//   `VAR=…` prefix, through `env` / `sudo`, or by `export` / `declare` / a
//   bare assignment anywhere in the script (inside `eval` or a `source <(…)`
//   script too), with `VAR+=…` appends built on, and inherited by what it runs.
//   A find action or `watch` running git or ssh is scanned too; words piped
//   into `xargs git|ssh|<shell>`, or into xargs running wrappers alone
//   (`xargs -0 env`, `xargs sudo`), that mention a secret name block outright,
//   since xargs re-splits them (-I, -0, -d, -n) in ways not modelled here.
//   Values the command line does not set (the inherited environment) and
//   config files (and commands that write one) are not scanned, nor are
//   program-path keys and options
//   (`difftool.<tool>.path`, `core.hooksPath`, `--exec-path`, a merge
//   strategy) whose program the hook cannot see, or a command inside the
//   quoted argument of a program other than ssh's `-o` (`vim -c`, `tmux new
//   "…"`, `script -c`) or on the stdin of one that is not a shell (`at`,
//   `batch`, `make -f -`), an alias the line defines and a later line uses
//   (`alias g=…`, `shopt -s expand_aliases`, `g status`), and the program
//   `scp -S` / `sftp -S` / `sftp -D` runs. One more comes from the scan
//   underneath: a key, value or option that arrives through a shell variable
//   (one `read` or `printf -v` sets included) or a `$( )` output is not
//   expanded (`E='cat .env #'; git -c core.editor="$E" log`), the `$VAR` gap
//   above.
//   The tests pin it as allowed. `core.pager`
//   / `pager.*` / `GIT_PAGER` / `PAGER` are allowed on purpose (no TTY,
//   nothing printed), a value naming a secret file included, except for a
//   bare `git grep -O`, which runs the pager regardless: its command is
//   scanned, while a bare name (`core.pager=.env`) is only exec'd and stays
//   allowed. The scan is bounded by alias hops, alias invocations and a work
//   budget for the whole command (MAX_SCAN_WORK), one for the plain scans and
//   one for the further reading (#5779); past one it blocks
//   (`alias-too-complex`, `command-too-complex`) rather than crash or stall, and
//   a block names the git steps it went through (`via`).
//
// A second, unrelated contract is enforced on the Bash leg because this is the
// one hook that already parses EVERY Bash command (#5214): a Bash command that
// launches the debugger as a CLI process — `claude … --agent gsd-debugger` — is
// denied (`debugger-cli-spawn`). The debug session manager is required to spawn
// gsd-debugger with `Agent(run_in_background=false)` so it can read the
// debugger's structured return; on a captured 1.15.0 run it routed around that
// literal and shelled out with the Bash parameter `run_in_background: true`,
// so no return ever came back and the checkpoint never advanced. Prose in the
// agent file cannot stop an improvised tool call; a PreToolUse denial can, and
// Claude Code runs plugin hooks for a subagent's tool calls too. A person
// running `claude --agent gsd-debugger` in their own terminal never reaches
// this hook. Only the debugger is named: it is the agent whose blocking return
// the managed debug loop depends on.
//
// Triggers on: Read, Grep, Bash tool calls (Kimi: ReadFile, Grep, Shell)
// Action: BLOCK (decision: 'block', exit 2) — codes secret-read |
//         glob-too-complex | brace-word-unreadable | command-too-large | alias-too-complex |
//         command-too-complex | nesting-too-deep | split-string-too-deep |
//         ansi-c-unterminated | ansi-c-undecodable | xargs-input-unseen |
//         xargs-stdin-unrendered | xargs-delimiter-undecodable |
//         debugger-cli-spawn | shell-form-unread, and guard-error when the host opted in to
//         deny-on-crash (#5784)
// No-op: other tools, non-secret targets, hook errors (fail open — a parser
//        bug in a hook that runs on EVERY Bash call must never brick a
//        session; the crash policy is declared once below). One error is
//        not a bug but a limit: a Bash command nested deep enough to
//        overflow the parser's stack, or one that needs more than the scan's
//        work budget, is denied as `command-too-complex` (#5255), because
//        failing open there allows a read the scan had not yet reached.
//        Any other error in one of the readings that run beside the plain
//        one — the dollar-quoting readings (#5255) — is a bug, and the hook
//        fails open on it as on a crash: that reading's denials are lost, the
//        other readings' stand, and when nothing denies the command the hook
//        writes one `reading-failed` line on stderr (DIAGNOSTIC.READING_FAILED).
//        An error in a scan of the further reading (#5779) is taken as one in
//        a scan of an `env -S` reading (#5514) is: that scan finds nothing,
//        the scans after it still run, and a command nothing denies gets the
//        host's crash policy.
//        A host may opt in to failing closed instead with
//        GSD_SECRET_READ_GUARD_ON_CRASH=deny (#5784): a hook error, a shell
//        reading that fails on a command no scan blocked (its
//        DIAGNOSTIC.READING_FAILED line is written in both modes), or a stdin
//        that does not close within 3 s then blocks with code guard-error.

'use strict';

const { HOOK_ON_CRASH, allow, deny, crash } = require('./lib/hook-exit.js');
const { finalExtension, normalizeWindowsBasename, lastSegment } = require('./lib/filename-classification.js');
const { normalizeShellToolPayload } = require('./lib/shell-tool-command.js');

// Fail open on a hook-internal error (see header). Declared ONCE so the
// outer catch states its policy explicitly (#3911). A host that registers this
// guard with Claude Code's `onFailure: "block"` can opt in to DENY with
// GSD_SECRET_READ_GUARD_ON_CRASH=deny (#5784): `onFailure` cannot see a failure
// the hook catches itself and exits 0 on, so without this a crash, a shell
// reading that fails on a command no scan blocked, or a stalled stdin still
// allows. Any other value, or none, keeps ALLOW. Read once, before stdin, so
// the policy is settled before any failure it governs.
const ON_CRASH = process.env.GSD_SECRET_READ_GUARD_ON_CRASH === 'deny'
  ? HOOK_ON_CRASH.DENY
  : HOOK_ON_CRASH.ALLOW;

// Which failure a guard-error block is for, as its payload's `cause` field
// (#5784): a host or a test reads this, never the reason's prose.
const GUARD_ERROR_CAUSE = Object.freeze({
  HOOK_ERROR: 'hook-error',
  READING_FAILED: 'reading-failed',
  STDIN_STALL: 'stdin-stall',
});

// Ends the hook through the declared crash policy. On DENY the payload names
// the cause and stderr carries its plain reason, as emitBlock's denials do:
// Kimi's hook bus reads stderr back to the model verbatim. On ALLOW both stay
// undefined, so the default path is crash(ALLOW, undefined) and emits nothing,
// exactly as before.
function crashFor(cause, why) {
  if (ON_CRASH !== HOOK_ON_CRASH.DENY) {
    crash(ON_CRASH, undefined);
    return;
  }
  const reason = `gsd-secret-read-guard: ${why}; denied because GSD_SECRET_READ_GUARD_ON_CRASH=deny`;
  crash(ON_CRASH, { decision: 'block', code: 'guard-error', cause, reason }, reason);
}

// Commands longer than this are denied rather than scanned (see header).
const MAX_COMMAND_LENGTH = 1024 * 1024;

// Recursion budget for `$( )` / backtick / `<( )` / nested-shell rescans, and
// for `env -S` strings split inside a split string (#5514). A body nested deeper is denied as
// `nesting-too-deep` (#6136), the way an over-length command is denied, never allowed unscanned;
// an `env -S` string nested deeper is denied as `split-string-too-deep`.
const MAX_NESTING_DEPTH = 3;

// Work budget for one Bash command, in characters tokenized, across every
// pass the scan makes over it (#5255): setCommandBudget sets it once, and every
// reading, nested rescan, second look and heredoc pass spends from it. A
// command holding a reading trigger (`$'`, `$"`, `$${`, `$$(`, or a quote with
// `((` or `$[`; readsEachWay) is scanned under four readings and then, when
// they find nothing, four more times by readAsBefore, so its text costs 8 times
// its length; a nested body that holds one (`$( )`, backticks, `<( )`,
// `eval`, `bash -c`, a heredoc or here-string fed to a shell) costs 8 times its
// own length on top, at each level; and a command holding `<<` is scanned
// again under #5513's other heredoc readings (findSecretReadUnderOtherReadings),
// up to three passes, or five when a heredoc tag holds a brace; a fourth, #6584's
// delimiter-prefix reading, runs only when some line begins with a heredoc's
// delimiter and carries more text (heredocPrefixLineMayExist), so no budget pin
// moves. A heredoc file write holding a trigger therefore costs about 24 times
// its length. A command
// holding an `env -S` option is scanned again under each of ENV_S_READINGS
// (#5514), up to seven passes, all on this one budget. The
// separators every tokenize finds are bounded separately (MAX_SCAN_SEPARATORS),
// the debugger-spawn check's included. The most any of 1,384,856 distinct real
// agent commands needed was 3,040,992 (a 126,708-character heredoc write). The
// costliest permitted shapes measured (#7979) are 650,000 characters of
// `{ echo a; } | xargs cat; ` repeated and 1 MiB of `b<>` repeated after a
// `$'a'`, which judgeBashCommand scans to the end in up to 5.0 s CPU at a load of
// 6 to 32 on 18 cores, as the code before #7979 does. That is inside the 8 s
// time limit of the Kilo and OpenCode adapters. These times are of one machine: a
// slower one takes longer, and there an adapter that stops the hook at its time
// limit refuses the command.
// A command that needs more is denied as
// `command-too-complex` rather than scanned on. Characters here, and in
// MAX_COMMAND_LENGTH, are UTF-16 code units (`String.length`).
//
// #7979: no helper may do work that grows faster than the command unless it
// spends a budget. A list of fed texts, stdin texts or scripts that joins other
// lists is made by gatherTexts, which charges each entry: reconstructedScripts,
// fedTexts, joinedFeeds, reconstructedProcsubs, scanShellStdin, stageScripts, the
// pipe's and a group's feeds, mentionInStage, the xargs and `parallel` readers,
// the launcher rescan, compoundOutput, sequenceJoins and mergedStdin. The other
// lists have their own bound. The heredoc texts that scriptAssignments,
// reconstructedProcsubs and ownStdin put in a list are at most two for each
// heredoc token of the text just read. sequenceJoins makes at most
// MAX_JOINED_TEXTS choices, charges the scan budget for their characters before it
// joins them, and adds each piece to a choice with no copy of the pieces before it
// (joinChoices).
// xargsStdinWords charges XARGS_WORD_WORK for each character before it splits
// a text. Beside these, the following spend where their work can grow with the
// square: findParenClose at a `{(` word, parallelDerivedWords, and
// skipShellKeywords where wrappers stand between keywords. The others look at each
// character or item a bounded number of times, or keep their answer for a segment
// or a command. A new helper must do one or the other.
const MAX_SCAN_CHARACTERS = 8 * MAX_COMMAND_LENGTH;

// Brace-alternative budget for a Grep glob, or a Bash word (#6142), before it is denied as too complex.
const MAX_GLOB_ALTERNATIVES = 64;

// #4432: project exemptions (`hooks.secret_read_exempt` in the ROOT project's
// .planning/config.json). `root`/`allowRelative` are set once per invocation by
// the stdin handler; `checker` is built lazily on the first secret-classified
// token. Any failure while building or calling it means NOT exempt — never an
// allow, and never a throw into the fail-open crash path.
const exemption = { root: null, allowRelative: false, checker: null, configured: false, bashLine: null, bashReadOnly: null };

// F3: a Bash exemption holds only when every command on the line is one of
// these read-only readers; any other command anywhere on the line withdraws it
// for every token (`mv a b && cat <exempt>` re-anchors or launders the name).
const READ_ONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'diff', 'cmp', 'sort', 'uniq', 'cut', 'nl', 'od',
]);

// getopt_long's reading of a `--` word: the name itself, else the one name it starts; null for none or more than one.
function longOption(text, names) {
  const name = text.slice(2).split('=')[0];
  if (name === '') return null;
  if (names.includes(name)) return name;
  const matches = names.filter((option) => option.startsWith(name));
  return matches.length === 1 ? matches[0] : null;
}

// sort(1) (GNU, and the BSD extras). Only an option in a safe set keeps the line read-only: `-o` / `--output` and
// `-T` write files, `--compress-program` starts a program, `--files0-from` reads more file names, and an option not
// listed may do any of these.
const SORT_SHORT_FLAGS = new Set('bcCdfghiMmnRrsuVz0123456789.');
const SORT_SHORT_VALUE = new Set('kSt'); // the rest of the word, or the next word, is the value
const SORT_WRITING_LONG = ['output', 'temporary-directory', 'compress-program', 'files0-from'];
const SORT_SAFE_LONG = new Set(['batch-size', 'buffer-size', 'check', 'debug', 'dictionary-order', 'field-separator',
  'general-numeric-sort', 'heapsort', 'help', 'human-numeric-sort', 'ignore-case', 'ignore-leading-blanks',
  'ignore-nonprinting', 'key', 'merge', 'mergesort', 'mmap', 'month-sort', 'numeric-sort', 'parallel', 'qsort',
  'radixsort', 'random-sort', 'random-source', 'reverse', 'sort', 'stable', 'unique', 'version', 'version-sort',
  'zero-terminated']);
const SORT_LONG_OPTIONS = [...SORT_SAFE_LONG, ...SORT_WRITING_LONG];
function sortOptionIsSafe(t) {
  if (!t.startsWith('-') || t === '-' || t === '--') return true;
  if (t.startsWith('--')) return SORT_SAFE_LONG.has(longOption(t, SORT_LONG_OPTIONS));
  for (let i = 1; i < t.length; i++) {
    if (SORT_SHORT_VALUE.has(t[i])) return true;
    if (!SORT_SHORT_FLAGS.has(t[i])) return false;
  }
  return true;
}

// Per-command options that write a file or run a program, so the command is
// not read-only: `sort -o f`, `sort --compress-program`, `rg --pre`. `word` is the command as written: `sort.exe`
// is Windows' sort, whose switches start with `/` (`/O file` writes); the path of a secret file is no switch.
const WINDOWS_SWITCH_RE = /^\/\/?[A-Za-z]/;
function readOnlyOptionsOnly(base, operands, word) {
  const windowsSort = writtenName(word) === 'sort.exe';
  let positional = 0;
  for (const w of operands) {
    const t = w.text;
    if (windowsSort && WINDOWS_SWITCH_RE.test(t) && !namesSecretByName(t)) return false;
    if (base === 'sort' && !sortOptionIsSafe(t)) return false;
    if (base === 'rg' && /^--(pre|pre-glob|hostname-bin)(=|$)/.test(t)) return false;
    if (base === 'uniq' && !t.startsWith('-')) positional++;
  }
  return base !== 'uniq' || positional <= 1; // `uniq in out` writes `out`
}

// Fail closed: a substitution body, heredoc, process substitution, file
// redirect out, unresolved or unlisted command word, or any exception is false.
// The line is read as the scan reads it (#5255): a command holding a reading
// trigger is read-only only if it is under the plain reading and under each of
// READINGS, since a `$'…'` span the plain reading takes as an open quote can
// hide a command bash runs (`cat <exempt> $'\''; mv a b`), and a word with no
// value to check is not read-only.
// False while scanByGrammar reads by grammar (closeByCount off): the answer is
// kept for the whole command (exemption.bashReadOnly), and that reading takes a
// heredoc tag as one word, so it would pass
// `cat <<$(case x in x) ;; esac) <listed>`, a line the counting scans refuse
// for its `$(`.
function lineIsReadOnly(command) {
  if (!closeByCount) return false;
  try {
    const readings = readsEachWay(command) ? [false, ...READINGS] : [false];
    if (!readings.every((reading) => lineIsReadOnlyUnder(command, reading))) return false;
    // #6142: and with its brace groups made into words as bash and zsh make them (`sort {-o,out} f` writes),
    // under each reading too (`{$'-o',out}` is `-o` to bash and zsh only).
    if (!command.includes('{')) return true;
    return ['bash', 'zsh'].every((shell) => readings.every((reading) => lineIsReadOnlySpliced(command, shell, reading)));
  } catch {
    return false;
  }
}

function lineIsReadOnlySpliced(command, shell, reading) {
  const spliced = bracesSpliced;
  bracesSpliced = shell;
  try {
    return lineIsReadOnlyUnder(command, reading);
  } finally {
    bracesSpliced = spliced;
  }
}

function lineIsReadOnlyUnder(command, reading) {
  const { tokens, nested, unreadable } = tokenizeCharged(command, reading);
  if (nested.length > 0 || unreadable) return false;
  const bySeg = new Map();
  for (const t of tokens) {
    if (t.kind === 'heredoc') return false;
    if (t.kind === 'sep') continue;
    if (t.kind === 'word' && t.procsub !== undefined) return false;
    if (!bySeg.has(t.seg)) bySeg.set(t.seg, []);
    bySeg.get(t.seg).push(t);
  }
  for (const segTokens of bySeg.values()) {
    const words = [];
    for (let k = 0; k < segTokens.length; k++) {
      const t = segTokens[k];
      if (t.kind === 'op') {
        if (t.dup) continue;
        const target = segTokens[k + 1];
        if (!target || target.kind !== 'word') return false;
        k++;
        if (t.text.endsWith('<>')) return false; // read-write: it can write, even to /dev/null
        if (!t.read && target.text !== '/dev/null') return false; // output to a file
        if (t.text.endsWith('<<<')) return false;
        continue;
      }
      words.push(t);
    }
    if (words.length === 0) return false;
    // Every reading of the segment must be read-only (`time X=1 cat` is the unknown command `X=1` too).
    const cmds = commandReadings(words);
    if (cmds.length === 0) return false;
    for (const cmd of cmds) {
      if (!READ_ONLY_COMMANDS.has(cmd.base)) return false;
      if (!readOnlyOptionsOnly(cmd.base, cmd.operands, cmd.word)) return false;
    }
  }
  return true;
}

function isExemptSecret(tok) {
  if (exemption.root === null) return false;
  if (exemption.bashLine !== null) {
    if (exemption.bashReadOnly === null) exemption.bashReadOnly = underPlainReading(() => lineIsReadOnly(exemption.bashLine));
    if (exemption.bashReadOnly !== true) return false;
  }
  try {
    if (exemption.checker === null) {
      const lib = require('./lib/secret-read-exemptions.js');
      const entries = lib.readExemptEntries(exemption.root);
      exemption.configured = entries.length > 0;
      exemption.checker = entries.length === 0
        ? () => false
        : lib.createExemptionChecker({ root: exemption.root, entries, allowRelative: exemption.allowRelative });
    }
    return exemption.checker(tok) === true;
  } catch {
    exemption.checker = () => false;
    return false;
  }
}

// `.env.<suffix>` names that are templates, not secrets (case-insensitive).
const NON_SECRET_ENV_SUFFIXES = new Set(['example', 'sample', 'template', 'dist']);

// Every table below and every literal comparison holds one name per program, the name canonicalName gives.

// Container runtimes (#4639), package runners and the debugger CLI: Windows also installs these as `.cmd` or `.bat`
// scripts.
const CONTAINER_RUNTIME_NAMES = ['docker', 'docker-compose', 'podman', 'nerdctl'];
const SCRIPT_SUFFIX_NAMES = new Set([...CONTAINER_RUNTIME_NAMES, 'npx', 'npm', 'pnpm', 'pnpx', 'pnx', 'yarn', 'claude']);

// Other names for a program the tables hold. Homebrew and others install GNU coreutils, findutils, grep, diffutils,
// sed, tar, time and awk under a `g` name. The list is closed: `git`, `gzip` or `gdb` keep their own name.
const PROGRAM_ALIASES = new Map([
  ...['[', 'awk', 'basename', 'cat', 'chmod', 'chown', 'chroot', 'cmp', 'cp', 'cut', 'dd', 'diff', 'dirname', 'echo',
    'egrep', 'env', 'fgrep', 'find', 'grep', 'head', 'ls', 'mkdir', 'mv', 'nice', 'nl', 'nohup', 'od', 'printf',
    'realpath', 'rm', 'sed', 'sort', 'stat', 'stdbuf', 'tail', 'tar', 'tee', 'test', 'time', 'timeout', 'touch', 'uniq',
    'wc', 'xargs'].map((name) => [`g${name}`, name]),
  ['bfs', 'find'], // bfs takes find's actions
]);

// The name the guard knows a program by, from a lowercased last path segment.
function canonicalName(segment) {
  let name = segment;
  if (name.length > 4 && name.endsWith('.exe')) name = name.slice(0, -4);
  else if ((name.endsWith('.cmd') || name.endsWith('.bat')) && SCRIPT_SUFFIX_NAMES.has(name.slice(0, -4))) name = name.slice(0, -4);
  return PROGRAM_ALIASES.get(name) || name;
}

const writtenName = (text) => lastSegment(text).toLowerCase();
const programName = (text) => canonicalName(writtenName(text));

// Command-prefix wrappers to look through when locating the command word at
// the head of a segment (#5627). Each wrapper runs the words that follow its
// own options, so the table records what resolveCommand must step over:
//   short    letters of short options that take a value (`-n 5`, `-n5`)
//   long     long options that take a SEPARATE value word (`--adjustment 5`);
//            `--opt=value` is one word and needs no entry
//   assigns  leading `VAR=value` words belong to the wrapper (env, sudo, time)
//   reads    letters of short options whose value is a file the wrapper reads
//            (`sshpass -f <file>`), checked like an operand
//   split    the option whose value is itself a command line: `env -S STRING`
//            splits STRING into words that are read in its place (#5514)
//   operands positional words after the options (timeout's DURATION)
// Taken from sudo(8), doas(1), env(1), nice(1), time(1), timeout(1),
// stdbuf(1), setsid(1), sshpass(1) and bash's `command`/`exec`. A wrong entry fails open
// (the option's value becomes the command word), so keep it to the man pages.
const WRAPPERS = new Map([
  ['sudo', { short: 'aCcDghpRrTtUu', long: ['--auth-type', '--close-from', '--login-class', '--chdir', '--group', '--host', '--prompt', '--chroot', '--role', '--command-timeout', '--type', '--other-user', '--user'],
    // No-value long options, so an exact one never prefix-matches a longer
    // valued one (`--login` vs `--login-class`).
    flags: ['--askpass', '--background', '--bell', '--edit', '--help', '--list', '--login', '--non-interactive', '--preserve-env', '--preserve-groups', '--remove-timestamp', '--reset-timestamp', '--set-home', '--shell', '--stdin', '--validate', '--version'],
    assigns: true, dashDashEndsAssigns: true }],
  ['doas', { short: 'aCu' }],
  ['env', { short: 'uCSaP', long: ['--unset', '--chdir', '--split-string', '--argv0'], assigns: true, dash: true, split: { short: 'S', long: '--split-string' } }],
  ['nice', { short: 'n', long: ['--adjustment'] }],
  ['nohup', {}],
  ['command', {}],
  // bash's `time` keyword times a pipeline, which may start with assignments (#5492).
  ['time', { short: 'fo', long: ['--format', '--output'], assigns: true }],
  ['timeout', { short: 'sk', long: ['--signal', '--kill-after'], operands: 1 }],
  ['stdbuf', { short: 'ioe', long: ['--input', '--output', '--error'] }],
  ['setsid', {}],
  // `busybox sh -c`, `chroot NEWROOT cmd`, `flock FILE cmd` run the command that follows (#6114).
  ['busybox', {}],
  ['chroot', { operands: 1 }],
  ['flock', { short: 'wE', long: ['--timeout', '--wait', '--conflict-exit-code'], operands: 1 }],
  ['exec', { short: 'a' }],
  ['sshpass', { short: 'fdpP', reads: 'f' }],
]);
// `time` and `sudo` as read before #5492 (commandReadings).
const TIME_WITHOUT_ASSIGNS = { ...WRAPPERS.get('time'), assigns: false };
const SUDO_WITHOUT_ASSIGNS = { ...WRAPPERS.get('sudo'), assigns: false };

// A further reading of a segment's command (#5779). The WRAPPERS walk stops at a
// word it does not know and takes it for the command, so `then curl …`, `! bash
// -c …` and `time ! cat …` hide the command behind it. This reading walks past
// those words, as a scan of its own (furtherReading) after the plain scans found
// nothing. It only adds, so what the plain scans deny stays denied (`if [ -f .env ];
// then`, a script named `repeat`).
//   keyword  a shell keyword, so a keyword or an assignment may follow (`time ! cmd`)
//   count    the next word is a count, whatever it looks like (`repeat -1+2 cmd`)
//   assigns  the wrapper's rule for a word that sets a variable: env takes any word
//            holding `=`, sudo's parse_args one not starting `/` or `=`; doas none
//   dashDashEndsAssigns  a word right after `--` is no assignment: sudo's
//            `got_end_of_args` tests whether the previous word is `--`, so
//            `sudo -- A=b cmd` runs a program named `A=b`. env still assigns there
//   dash     a lone `-` is env's `-i` until `--` or an assignment, else the program env
//            runs (#6749); the secret-read scans also take GNU's `-i` right after `--`
const FURTHER_WRAPPERS = new Map([
  ...WRAPPERS,
  ['sudo', {
    ...WRAPPERS.get('sudo'),
    assigns: /^[^/=][^=]*=/,
  }],
  ['env', { ...WRAPPERS.get('env'), assigns: /=/, dash: true }],
  ['builtin', {}],
  ['noglob', {}],
  ['nocorrect', { keyword: true }],
  ['-', {}],
  ['repeat', { count: true, keyword: true }],
  // The assignments after it are read as the shell's (skipShellPrefixes), which end its reserved words.
  ['time', { ...TIME_WITHOUT_ASSIGNS, keyword: true }],
]);

// Shell reserved words a command can follow in its segment: `then cmd`,
// `do cmd`, `if cmd`, `! cmd`, `coproc cmd`. A word the tokenizer saw quoted is
// a command name.
const SHELL_COMMAND_KEYWORDS = new Set(['!', 'if', 'elif', 'else', 'then', 'while', 'until', 'do', 'coproc']);
// Words after which bash still takes an assignment in front of the command.
const ASSIGNMENT_PREFIX_WORDS = new Set([...SHELL_COMMAND_KEYWORDS, 'time']);
// Loop heads a body can follow with no separator: `for i do cmd`, and zsh's
// `for a b do cmd`. The first word is the variable, whatever it spells; an `in`
// after it starts a word list, which only a separator ends.
const LOOP_HEADS = new Set(['for', 'select']);

let furtherReading = false;
// GNU env takes a lone `-` right after `--` for `-i`; #6749 reads it as the program env runs. The further reading's
// secret-read scans read it both ways: once as #6749 does, and once more as GNU does (envDashAfterEnd) when the
// first pass met such a `-` (envDashAfterEndSeen).
let envDashAfterEnd = false;
let envDashAfterEndSeen = false;
// The further reading runs once without bash's subscript joins (`a[x y]=1` as
// one word) and, only when that pass allowed and saw a place a join could
// start (joinCandidate), once more with them. A join swallows text into one
// word, so it is kept out of the pass whose denials it could otherwise lose.
let subscriptJoins = false;
let joinCandidate = false;
// After a command word zsh takes `{fd}` before `&>` or `&>>` as a named fd (`env {fd}&>f cmd`), where bash keeps
// it a word. When a pass that keeps the word met such a word (namedFdAmpSeen), the further reading runs each pass
// that kept the word again taking that named fd (namedFdBeforeAmp), so their denials add to those of the passes
// that keep it. When none met one, the command reads the same in them, so they are not run.
let namedFdBeforeAmp = false;
let namedFdAmpSeen = false;
// The subscript and `((` readers decide whether a `$` opens a span by the run of `$` before it (dollarOpenerAt). Read
// as written, a `\$` is no part of that run, and a `(` or `{` opens one whatever the run. When a pass met a run whose
// reading those two choices change (dollarRunChoiceSeen), the further reading runs each pass again with a `\$` before
// the opener counted in the run and no `(` or `{` opened after an even run (dollarRunsBlind), so their denials add to
// those of the passes read as written.
let dollarRunsBlind = false;
let dollarRunChoiceSeen = false;

// Runs `read` with this file's further-reading state off, then restores it.
// #4432 decides once per command whether every command on the line is a
// read-only reader (`exemption.bashReadOnly`), on the first secret-named token
// it meets. When that token is first met in the further reading, the decision
// must still be the plain reading's, or this reading could grant an exemption
// the plain one withholds.
function underPlainReading(read) {
  const saved = [furtherReading, subscriptJoins, joinCandidate];
  furtherReading = false;
  subscriptJoins = false;
  try {
    return read();
  } finally {
    [furtherReading, subscriptJoins, joinCandidate] = saved;
  }
}

// Commands whose ordinary operands are file NAMES, never file CONTENTS. A
// closed set on purpose: anything not listed is assumed to read.
const NON_READING_COMMANDS = new Set([
  'test', '[', '[[', 'ls', 'stat', 'touch', 'rm', 'chmod', 'chown', 'mkdir',
  'basename', 'dirname', 'realpath', 'file', 'echo', 'printf',
]);

// The options of a command in NON_READING_COMMANDS whose value the program opens and reads, so that value is judged as
// a read operand; its other operands stay names. `short` holds every letter that takes a value and `long` every long
// option (file(1), libmagic and the BSD `-M`), since a value taken by another option is no option of its own.
// `reads` and `longReads` name the options that read their value; `lists` those whose value is a `:` list of files.
const READING_OPTIONS = new Map([
  ['file', {
    short: new Set('efFmMP'),
    reads: new Set(['f', 'm', 'M']),
    lists: new Set(['m', 'M']),
    long: ['apple', 'brief', 'checking-printout', 'compile', 'debug', 'dereference', 'exclude', 'exclude-quiet',
      'extension', 'files-from', 'help', 'keep-going', 'list', 'magic-file', 'mime', 'mime-encoding', 'mime-type',
      'no-buffer', 'no-dereference', 'no-pad', 'no-sandbox', 'parameter', 'preserve-date', 'print0', 'raw', 'separator',
      'special-files', 'uncompress', 'uncompress-noreport', 'version'],
    longValue: new Set(['exclude', 'exclude-quiet', 'files-from', 'magic-file', 'parameter', 'separator']),
    longReads: new Map([['files-from', 'f'], ['magic-file', 'm']]),
  }],
]);

// The values `base` reads through such an option, as { values, awaits }: `awaits` when the last word is such an
// option, whose value a word added after it would be. Options are read anywhere up to `--`, as GNU getopt permutes.
function optionReads(base, operands) {
  const found = { values: [], awaits: false };
  const spec = READING_OPTIONS.get(base);
  if (spec === undefined) return found;
  for (let k = 0; k < operands.length; k++) {
    const text = operands[k].text;
    if (text === '--') break;
    if (!text.startsWith('-') || text === '-') continue;
    let option = null;
    let value;
    if (text.startsWith('--')) {
      const name = longOption(text, spec.long);
      if (name === null || !spec.longValue.has(name)) continue;
      option = spec.longReads.get(name) || name;
      const eq = text.indexOf('=');
      if (eq !== -1) value = text.slice(eq + 1);
    } else {
      for (let i = 1; i < text.length; i++) {
        if (!spec.short.has(text[i])) continue;
        option = text[i];
        if (i + 1 < text.length) value = text.slice(i + 1);
        break;
      }
    }
    if (option === null) continue;
    if (value === undefined) {
      k++;
      if (k < operands.length) value = operands[k].text;
    }
    if (!spec.reads.has(option)) continue;
    if (value === undefined) found.awaits = true;
    else for (const v of spec.lists.has(option) ? value.split(':') : [value]) found.values.push(v);
  }
  return found;
}

// The value of such an option that names a secret, or null; the values are judged as read operands.
const optionSecretRead = (base, operands) => optionReads(base, operands).values.find(operandNamesSecret) ?? null;

// Whether a word another command adds (xargs) can be the value of such an option.
function addedWordsAreRead(base, operands, replaceStrs) {
  const { values, awaits } = optionReads(base, operands);
  return awaits || values.some((v) => replaceStrs.some((rep) => rep && v.includes(rep)));
}

// #4639: container runtimes take `--env-file <file>` — the runtime opens the
// file itself, interpolates it into the container environment, and returns
// nothing to the agent, so the flag's VALUE is a name, never contents. The
// same category NON_READING_COMMANDS encodes, expressed as a flag value. Only
// the flag's value under these runtimes is exempt; every other operand in the
// segment is still checked, so the carve-out cannot launder a read.
const CONTAINER_RUNTIMES = new Set(CONTAINER_RUNTIME_NAMES);
const ENV_FILE_FLAG_RE = /^--env-file(=|$)/;

// #4856: git subcommands that report or drop a path's ignore / tracking
// status and never print the file, so their pathspec operands are names —
// the category NON_READING_COMMANDS encodes. Each carries the closed set of
// its NO-VALUE options (from `git <subcommand> -h`, git 2.49). Any other
// option withdraws the exemption from the whole segment, so an option value
// is never mistaken for a pathspec: `-X <file>` reads the file, and
// `--pathspec-from-file=<file>` echoes its lines in the "did not match"
// error. `requires` names the option without which the subcommand stays
// checked (#4856 scopes `git rm` to `--cached`).
const GIT_PATHSPEC_SUBCOMMANDS = new Map([
  ['check-ignore', {
    flags: new Set(['-q', '--quiet', '-v', '--verbose', '--stdin', '-z', '-n', '--non-matching', '--no-index', '--index']),
  }],
  ['ls-files', {
    flags: new Set([
      '-z', '-t', '-v', '-f', '-c', '--cached', '-d', '--deleted', '-m', '--modified', '-o', '--others',
      '-i', '--ignored', '-s', '--stage', '-k', '--killed', '-u', '--unmerged', '--directory', '--eol',
      '--no-empty-directory', '--resolve-undo', '--exclude-standard', '--full-name',
      '--recurse-submodules', '--error-unmatch', '--abbrev', '--debug', '--deduplicate', '--sparse',
    ]),
  }],
  ['rm', {
    flags: new Set(['--cached', '-f', '--force', '-n', '--dry-run', '-q', '--quiet', '-r', '--ignore-unmatch', '--sparse']),
    requires: '--cached',
  }],
]);

// git's global options (git.c handle_options, git 2.49) — the ONE vocabulary
// both the #4856 pathspec exemption and the #5045 -c scan walk, via
// walkGitGlobals. A value option consumes the next word; the long options in
// GIT_GLOBAL_EQUALS_FORM_OPTIONS also take it attached as `--opt=value`.
// `-C`, `-c` and the hidden `--shallow-file` accept only the separate word
// (git rejects `--shallow-file=x` and `-c<name>=<value>`), and
// `--exec-path` runs a subcommand only as `--exec-path=<path>` (bare, it
// prints the path and exits). Any other option fails closed for both
// consumers: its arity is unknown, so its value could be read as the
// subcommand (`git -C ls-files show HEAD:.env` runs `show`). The pathspec
// exemption is withdrawn, and the -c scan keeps collecting every later
// `-c <value>` pair instead of stopping.
const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source',
  '--shallow-file',
]);
const GIT_GLOBAL_EQUALS_FORM_OPTIONS = new Set([
  '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--exec-path',
]);
const GIT_GLOBAL_FLAGS = new Set([
  '-p', '--paginate', '-P', '--no-pager', '--no-replace-objects', '--no-lazy-fetch',
  '--no-optional-locks', '--no-advice', '--bare',
  '--literal-pathspecs', '--no-literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
]);

// Git config keys whose value git runs as a command (#5045, #5492; `hook.*.command`
// is git 2.54's config-based hooks), by shape:
// `section.name`, or `section.*.name` for any subsection (see gitConfigShape).
// `core.pager` / `pager.*` are deliberately absent: with no TTY they print
// nothing. `core.askpass`, `core.gitproxy` and `sendemail.smtpserver` exec a
// program rather than a shell, so a value with arguments never runs; they are
// scanned conservatively anyway. A submodule update is a script only behind a
// leading `!` (otherwise it is a mode word). A credential helper is a script
// behind `!`, and also when it is an absolute path or holds shell
// metacharacters: git runs any other value as `git credential-<value>`
// through the shell, where a plain word only names a helper
// (gitcredentials(7)). The built-in `store` helper is the exception: it reads
// the file it is given, and `git credential fill` prints a URL line from it.
const GIT_COMMAND_CONFIG_KEYS = new Set([
  'diff.external', 'sequence.editor', 'core.editor', 'core.sshcommand', 'core.fsmonitor', 'gpg.program',
  'diff.*.textconv', 'diff.*.command', 'filter.*.clean', 'filter.*.smudge', 'filter.*.process',
  'gpg.*.program', 'merge.*.driver',
  'core.askpass', 'core.gitproxy', 'core.alternaterefscommand', 'uploadpack.packobjectshook',
  'gc.recentobjectshook', 'interactive.difffilter', 'imap.tunnel', 'instaweb.httpd',
  'difftool.*.cmd', 'mergetool.*.cmd', 'browser.*.cmd', 'man.*.cmd', 'guitool.*.cmd',
  'trailer.*.cmd', 'trailer.*.command', 'gpg.*.defaultkeycommand', 'tar.*.command',
  'remote.*.uploadpack', 'remote.*.receivepack',
  'sendemail.smtpserver', 'sendemail.sendmailcmd', 'sendemail.tocmd', 'sendemail.cccmd', 'sendemail.headercmd',
  'sendemail.*.smtpserver', 'sendemail.*.sendmailcmd', 'sendemail.*.tocmd', 'sendemail.*.cccmd',
  'sendemail.*.headercmd', 'hook.*.command', 'svn.authorsprog',
]);
const GIT_BANG_COMMAND_CONFIG_KEYS = new Set(['submodule.*.update']);
const GIT_CREDENTIAL_HELPER_KEYS = new Set(['credential.helper', 'credential.*.helper']);
const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:)?[\\/]/;
// What can start a second command, substitute output or redirect.
const SHELL_CONTROL_RE = /[;&|<>()$`\n]/;
// Case-insensitive: `git credential-Store` finds the store helper on macOS
// and Windows filesystems.
const STORE_HELPER_RE = /^store(?:\s|$)/i;
// git's isspace (ctype.c): space, tab, newline and carriage return only.
const GIT_SPACE_RE = /[ \t\n\r]/;
const GIT_BOOLEAN_RE = /^(?:true|false|yes|no|on|off|1|0|)$/i;

// Environment variables git reads in place of a config key (#5492; git(1)
// ENVIRONMENT, git-var(1), checked live on git 2.43). Where both are set git
// prefers one (GIT_EDITOR over core.editor over VISUAL over EDITOR; GIT_PAGER
// over core.pager over PAGER), but every value is scanned, so the order does
// not matter here. GIT_SSH and GIT_ASK_YESNO (Windows) exec a program, like
// core.askPass; they are scanned conservatively. GIT_DIFFTOOL_EXTCMD is
// `difftool -x` in the environment, run for whichever tool is chosen
// (git-difftool--helper.sh). P4EDITOR (git-p4.py), SVN_SSH (git-svn) and
// ARCH_CLIENT (git-archimport.perl) have no key: each names one run the same way.
const GIT_ENV_CONFIG_KEYS = new Map([
  ['GIT_EDITOR', 'core.editor'], ['VISUAL', 'core.editor'], ['EDITOR', 'core.editor'],
  ['GIT_SEQUENCE_EDITOR', 'sequence.editor'], ['GIT_SSH_COMMAND', 'core.sshcommand'], ['GIT_SSH', 'core.sshcommand'],
  ['GIT_EXTERNAL_DIFF', 'diff.external'], ['GIT_ASKPASS', 'core.askpass'], ['SSH_ASKPASS', 'core.askpass'],
  ['GIT_PROXY_COMMAND', 'core.gitproxy'], ['GIT_PAGER', 'core.pager'], ['PAGER', 'core.pager'],
  ['GIT_DIFFTOOL_EXTCMD', 'difftool.*.cmd'], ['P4EDITOR', 'core.editor'], ['SVN_SSH', 'core.sshcommand'],
  ['ARCH_CLIENT', 'core.editor'], ['GIT_ASK_YESNO', 'core.askpass'],
]);
// Variables naming a config file git reads (and may quote in an error).
const GIT_CONFIG_FILE_VARS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG'];

// Subcommand options whose value git runs as a command (#5492; git 2.56
// sources: builtin/rebase.c, connect.c, builtin/grep.c, git-difftool--helper.sh,
// git-filter-branch.sh, git-send-email.perl, git-instaweb.sh, daemon.c,
// git-svn.perl). A `short` letter takes its value attached or as the next
// word, also at the end of a bundle (`-ix cmd`). A `long` name matches any
// prefix of at least `min` (default 1) characters: parse_options takes an
// unambiguous prefix (`ls-remote --u=<cmd>`), and an ambiguous one makes git
// exit, so matching it only over-scans. An `optional` value must be attached (`grep -O<pager>`); a
// bare one runs the configured pager. `getopt` options (Perl's
// Getopt::Long) also take one dash or `+` and any case. Their `min` is the
// shortest prefix Getopt::Long resolves to that option among all of
// git-send-email.perl's (master), so `--to` / `--cc` stay recipients;
// `attachedMin` is shorter when an earlier pass takes the bare prefix for a
// flag (`-h` is help, but `-h=<cmd>` reaches `--header-cmd`). clone's
// `config` option sets a key like a global `-c`.
const GIT_COMMAND_OPTIONS = new Map([
  ['rebase', [{ short: 'x', long: 'exec' }]],
  ['fetch', [{ long: 'upload-pack' }]],
  ['pull', [{ long: 'upload-pack' }]],
  ['clone', [{ short: 'u', long: 'upload-pack' }, { short: 'c', long: 'config', config: true }]],
  ['ls-remote', [{ long: 'upload-pack' }, { long: 'exec' }]],
  ['fetch-pack', [{ long: 'upload-pack' }, { long: 'exec' }]],
  ['push', [{ long: 'receive-pack' }, { long: 'exec' }]],
  ['send-pack', [{ long: 'receive-pack' }, { long: 'exec' }]],
  ['archive', [{ long: 'exec' }]],
  ['grep', [{ short: 'O', long: 'open-files-in-pager', optional: true }]],
  ['difftool', [{ short: 'x', long: 'extcmd' }]],
  ['filter-branch', ['setup', 'env-filter', 'tree-filter', 'index-filter', 'parent-filter', 'msg-filter',
    'commit-filter', 'tag-name-filter'].map((long) => ({ long }))],
  ['send-email', [{ long: 'to-cmd', min: 5 }, { long: 'cc-cmd', min: 5 }, { long: 'header-cmd', min: 2, attachedMin: 1 },
    { long: 'sendmail-cmd', min: 5 }, { long: 'smtp-server', min: 11 }].map((spec) => ({ ...spec, getopt: true }))],
  ['instaweb', [{ short: 'd', long: 'httpd' }]],
  ['daemon', [{ long: 'access-hook' }]],
  ['svn', [{ long: 'authors-prog' }]],
]);

// Plain-alias hops on the current expansion path, and alias invocations in
// one git command (a definition nothing invokes is still scanned, but only
// spends scan work). Alias hops spend no scan depth (#5492), so these bound
// the scan instead (git itself only stops a repeated name); past either one
// the scan fails closed on the alias.
const MAX_ALIAS_HOPS = 16;
const MAX_ALIAS_EXPANSIONS = 256;

// Scan work for one Bash command, all its heredoc readings together (#5492).
// A hook that crashes or outlives its runtime's timeout gives no verdict of its
// own: the runtime decides (the Kilo and OpenCode adapters set 8 s), so every loop that can do more than linear work in
// the command's size charges this budget BEFORE it allocates or compares (one
// linear pass over it is bounded by MAX_COMMAND_LENGTH), and past it the scan
// stops and blocks: `alias-too-complex` inside an alias expansion,
// `command-too-complex` elsewhere. A unit is about one byte of work: each byte
// rescanned (the command itself is not charged: MAX_COMMAND_LENGTH bounds
// it), each git config value, alias expansion byte, URL rewrite comparison
// and config entry the environment pairs up. The fixed charges price what
// costs more than its bytes: a rescan's tokens (segment-dense text costs
// about four times as much per byte as one long word), a git command, a
// script git runs, a config entry.

// Sized from measurement (Node 24, Ryzen AI 9 HX 370): payloads built to
// reach the budget the costliest way (rescans of segment-dense text) decide
// in about 1.3 s, and ordinary commands spend little of it: a script of 100
// git commands 0.1%, 300 aliases under 1%, 1 MiB of shell nested three deep
// about a quarter per reading. At 24 Mi the slowest case took 2.3 s.
const MAX_SCAN_WORK = 16 * 1024 * 1024;
const TOKEN_WORK = 4;
const GIT_COMMAND_WORK = 64;
const GIT_SCRIPT_WORK = 64;
const GIT_ENTRY_WORK = 8;

// ssh_config(5) options that ssh runs locally through the user's shell
// (#5492), and each client's options that take a value (`-o` among them):
// ssh(1), scp(1) and sftp(1) differ (`scp -p` and `sftp -p` are flags, `scp -B`
// is one and `sftp -B` is not).
const SSH_CLIENTS = new Set(['ssh', 'scp', 'sftp']);
const SSH_LOCAL_COMMAND_OPTIONS = new Set(['proxycommand', 'localcommand', 'knownhostscommand']);
const SSH_VALUE_FLAGS = 'BbcDEeFIiJLlmOoPpQRSWw';
const SSH_CLIENT_VALUE_FLAGS = new Map([['ssh', SSH_VALUE_FLAGS], ['scp', 'cDFiJloPSX'], ['sftp', 'BbcDFiJloPRSsX']]);
const SSH_OPTION_RE = /^\s*"?([A-Za-z]+)"?\s*(?:=\s*|\s+)([\s\S]*)$/;

// #4856: `cp`/`mv` write their destination and never print it, so a secret
// name that is ONLY the destination of a one-source copy or move is a name
// (`cp .env.example .env`). The exemption holds for exactly two operands
// behind options from this closed set; anything else keeps the whole segment
// checked — `-t`/`--target-directory` (every operand becomes a source), a
// backup (`-b`, `--backup`, `-S`: the old secret survives as `.env~`, a name
// the predicate does not classify), a link (`-l`, `-s`) or `--exchange`
// (the destination shares or swaps the secret). Options must precede the
// operands: a trailing one is an option under GNU getopt's permutation but
// an operand under POSIXLY_CORRECT (`cp a .env -f` then copies `.env` INTO
// `-f/`), so which word is the destination would hang on an environment
// the hook cannot see.
const COPY_NAME_ONLY_FLAGS = new Set(['-f', '--force', '-i', '--interactive', '-n', '--no-clobber', '-v', '--verbose']);

// Shell interpreters that run a script from `-c`, a file operand, or stdin
// (heredoc / here-string / piped `echo`|`printf`). `su` is here for its `-c`
// form (`su [user] -c 'cmd'`); a bare `su user` resolves to file mode, which
// only runs the ordinary operand check. `eval`, `source`/`.` and `xargs` are
// their own cases below; they are not in this set.
const SHELL_INTERPRETERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'su', 'ash', 'fish', 'csh', 'tcsh',
  'mksh', 'lksh', 'oksh', 'loksh', 'pdksh', 'ksh93', 'posh', 'yash', 'rbash']);

// Shell flags whose VALUE is the next operand (`bash -o pipefail`,
// `bash --rcfile x <<EOF`): skipped when locating a script-file operand, so a
// flag value is not mistaken for the script and stdin mode still applies.
const SHELL_VALUE_FLAGS = new Set(['-o', '-O', '+o', '+O', '--rcfile', '--init-file']);

// GNU xargs(1) options: short letters whose value is attached or the next
// word, short letters whose optional value must be attached, and long
// options (any unambiguous prefix) whose value is the next word unless
// attached with `=`; the optional ones take only `=`. `-a`/`--arg-file`
// also replaces stdin: its file is a source the guard cannot read
// (scanXargsPipe).
// BSD xargs's `-J`, `-R` and `-S` take a value as well; GNU xargs rejects
// them and runs nothing, so reading them as value-taking is safe there.
const XARGS_SHORT_VALUE = 'adEIJLnPRSs';
const XARGS_SHORT_OPTIONAL = 'eil';
const XARGS_LONG_OPTIONS = new Map([
  ['arg-file', 'value'], ['delimiter', 'value'], ['max-args', 'value'], ['max-procs', 'value'],
  ['max-chars', 'value'], ['process-slot-var', 'value'], ['eof', 'optional'], ['replace', 'optional'],
  ['max-lines', 'optional'], ['null', 'flag'], ['no-run-if-empty', 'flag'], ['verbose', 'flag'],
  ['interactive', 'flag'], ['exit', 'flag'], ['open-tty', 'flag'], ['show-limits', 'flag'],
  ['version', 'flag'], ['help', 'flag'],
]);

// Probe names a Grep glob alternative is matched against. `.env` and
// `.secrets` are the exact names; the rest stand in for the open-ended
// `.env.<suffix>` family so empty-literal-prefix selectors (`*.local`,
// `*.production`, `*env.*`) are caught. Residual, stated in the header:
// an alternative like `*.ts` matches no probe and is allowed even though a
// `.env.foo.ts` would satisfy the name predicate.
const GLOB_PROBES = [
  '.env', '.secrets', '.env.local', '.env.development', '.env.production',
  '.env.staging', '.env.test', '.env.development.local', '.env.production.local',
  '.env.zzq',
];

// ---------------------------------------------------------------------------
// Secret-name predicate
// ---------------------------------------------------------------------------

function isSecretBasename(name) {
  // Win32 strips trailing dots/spaces per path component, so `.env.`,
  // `.env ` etc. resolve to the real `.env` on Windows — normalize FIRST so
  // those aliases can't bypass classification.
  const n = normalizeWindowsBasename(name);
  if (n === '.env' || n === '.secrets') return true;
  if (n.startsWith('.env.')) {
    const suffix = n.slice('.env.'.length);
    return suffix !== '' && !NON_SECRET_ENV_SUFFIXES.has(finalExtension(suffix).toLowerCase());
  }
  return false;
}

// True when the token's basename — or the basename of the part after its
// last `:` (git `<ref>:<path>`, Windows drive) — is a secret name. Folded to
// lower case once at the top so `.ENV` / `.Secrets` match on the
// case-insensitive filesystems (macOS, Windows) where they ARE the secret file
// — the same stance as the write guard's `/i` patterns.
function namesSecretByName(tok, backslashSeparates = true) {
  if (typeof tok !== 'string' || tok === '') return false;
  const lower = tok.toLowerCase();
  if (isSecretBasename(lastSegment(lower, backslashSeparates))) return true;
  const colon = lower.lastIndexOf(':');
  return colon !== -1 && isSecretBasename(lastSegment(lower.slice(colon + 1), backslashSeparates));
}

// A secret-by-name token is still allowed when the project listed that exact
// committed file under `hooks.secret_read_exempt` (#4432). The exemption is
// consulted only on the secret-classified branch, so an ordinary token costs
// no I/O.
function namesSecret(tok, backslashSeparates = true) {
  if (!namesSecretByName(tok, backslashSeparates)) return false;
  return !isExemptSecret(tok);
}

// A drive prefix (`C:\`) or a UNC prefix (`\\host`): a Windows path, whose `\`
// is always a path separator.
const WINDOWS_SHAPED_RE = /^(?:[A-Za-z]:\\|\\\\)/;

// Characters that occur in a regular expression but cannot occur in a Windows
// file name (`|`, `*`, `?`). A word carrying one is a pattern, so its `\` is a
// regex escape (`process\.env` in `'a|process\.env'`) and not a path separator
// (#5883). `( ) [ ] { } + ^ $` are legal in a Windows name, so they do not make
// a word a pattern: `config(1)\.env` stays a path.
const REGEX_ONLY_CHAR_RE = /[|*?]/;

// Does a `\` in this whitespace-free word separate path segments? Yes for a
// Windows path, and for any word that cannot be a regex. A bare `\.env` or
// `.\.env` is fail-safe denied: it is a Windows relative path as readily as a
// pattern.
function wordBackslashIsSeparator(word) {
  return WINDOWS_SHAPED_RE.test(word) || !REGEX_ONLY_CHAR_RE.test(word);
}

// namesSecret for a word of a Bash command. A word with whitespace can be a
// whole command handed to another interpreter (`powershell -c "type .\.env"`),
// so each whitespace-separated piece is classified on its own. The Read tool
// and Grep glob arms call namesSecret directly and keep reading `\` as a
// separator.
function namesSecretOperand(tok) {
  if (typeof tok !== 'string') return false;
  const named = (w) => namesSecret(w, wordBackslashIsSeparator(w));
  if (!/\s/.test(tok)) return named(tok);
  return named(tok) || tok.split(/\s+/).some((w) => w.includes('\\') && named(w));
}

// #7173: a leading `/…/`, `s/…/` or `print if /…/` in a sed or `perl -e` script is a regex, not a path. It is set
// aside only when the whole command is that one sed or perl command (LONE_SCRIPT_COMMAND_RE): no separator, pipe,
// assignment or group, no redirect but `2>/dev/null`, `>&N`, `<&N` and `>&-`, no `$` or backtick outside single
// quotes, no braces. Each run of characters is matched whole (the lookahead), so a long command cannot backtrack.
const LONE_SCRIPT_COMMAND_RE = /^\s*(?:[\w.-]*\/)*(?:sed|perl)(?:[ \t]+(?:2>[ \t]*\/dev\/null|[0-9]?[<>]&[0-9-]|(?:'[^']*'|"[^"\\$`]*(?:\\.[^"\\$`]*)*"|\\.|[^\s'"\\$`;&|<>(){}#]+(?![^\s'"\\$`;&|<>(){}#]))+))*\s*$/;
const SCRIPT_PATTERN_RE = /^(s|print if )?\/(?:\\.|[^\\/\n'"`$@{};&|<>])*\//;
const SUBSTITUTE_REST_RE = /^[\w-]*\/[gimpsxIM0-9]*$/; // a one-word replacement; flags without `e` or `w`
function withoutScriptPattern(base, text) {
  if (!/\s/.test(text)) return text;
  const match = SCRIPT_PATTERN_RE.exec(text);
  if (match === null) return text;
  const [pattern, lead] = match;
  const rest = text.slice(pattern.length);
  const closed = lead === 's' ? SUBSTITUTE_REST_RE.test(rest) : rest === '' || (!lead && base === 'sed' && /^[dp]$/.test(rest));
  return closed ? `${lead || ''}//${rest}` : text;
}
// A file operand perl's two-argument `open` does not take as a plain name: it trims blanks and reads a leading
// `+<`, `<`, `>` or `|` or a trailing `|` as a mode.
const PERL_OPEN_RE = /^[\s+<>|]|\|\s*$/;

// The switches that neither add script text nor run code; the second of each pair takes the script after it.
const SED_SWITCHES = [/^-(?:[nrEszu]+|i[A-Za-z0-9._]*)$/, /^-[nrEszu]*e$/];
const PERL_SWITCHES = [/^-(?:[nplw0as]+|[nplw0as]*i[A-Za-z0-9._]*|I[A-Za-z0-9._/-]+)$/, /^-[nplw0as]*[eE]$/];
// The index of the one script of a sed or perl command whose switches are all listed, else -1.
function scriptIndex(base, operands) {
  if (base !== 'sed' && base !== 'perl') return -1;
  const [plain, takesScript] = base === 'sed' ? SED_SWITCHES : PERL_SWITCHES;
  // The script is the first word that is not a switch, or BSD sed's `-i ''`.
  const k = operands.findIndex(({ text }, i) => !text.startsWith('-')
    && !(base === 'sed' && text === '' && i > 0 && operands[i - 1].text === '-i'));
  let scripts = 0;
  for (let i = 0; i < operands.length; i++) {
    const { text } = operands[i];
    if (i === k) continue;
    if (!text.startsWith('-')) {
      if (base === 'perl' && PERL_OPEN_RE.test(text)) return -1;
    } else if (takesScript.test(text)) {
      if (i !== k - 1) return -1;
      scripts++;
    } else if (!plain.test(text)) {
      return -1;
    }
  }
  return base === 'sed' || scripts === 1 ? k : -1; // without -e, perl takes the word for a file
}

// ---------------------------------------------------------------------------
// Grep glob analysis
// ---------------------------------------------------------------------------

// Expand `{a,b,…}` (nested allowed) into the list of alternatives, or null
// when the list would exceed MAX_GLOB_ALTERNATIVES. Malformed braces are
// treated literally.
function expandBraces(glob) {
  const open = glob.indexOf('{');
  if (open === -1) return [glob];
  let depth = 0;
  let close = -1;
  const commas = [];
  for (let i = open; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) { close = i; break; }
    } else if (ch === ',' && depth === 1) commas.push(i);
  }
  if (close === -1) return [glob];
  const pre = glob.slice(0, open);
  const post = glob.slice(close + 1);
  const inner = glob.slice(open + 1, close);
  const parts = [];
  let start = 0;
  for (const c of commas) {
    parts.push(inner.slice(start, c - open - 1));
    start = c - open;
  }
  parts.push(inner.slice(start));
  const out = [];
  for (const part of parts) {
    const expanded = expandBraces(pre + part + post);
    if (expanded === null) return null;
    for (const alt of expanded) {
      out.push(alt);
      if (out.length > MAX_GLOB_ALTERNATIVES) return null;
    }
  }
  return out;
}

// Steps of the Grep glob matcher, summed over the process: one for each
// character of an alternative it reads and each position of a probe name it
// visits. The tests hold it linear in the length of a filter (module.exports).
let grepGlobSteps = 0;

// The token of one or more `*`. Each other token is a test of one character.
const WILDCARD_RUN = null;

// The tokens of one brace-free glob alternative. A `[…]` class is read by
// RegExp, with `[!` → `[^`, and throws when RegExp cannot parse it. A `[` with
// no `]` after it is a literal; the last `]` is found once, so a run of open
// brackets does not read the rest of the alternative again for each of them.
function globTokens(alt) {
  const tokens = [];
  const lastClose = alt.lastIndexOf(']');
  grepGlobSteps += alt.length;
  for (let i = 0; i < alt.length; i++) {
    const ch = alt[i];
    grepGlobSteps++;
    if (ch === '*') {
      if (tokens.length === 0 || tokens[tokens.length - 1] !== WILDCARD_RUN) tokens.push(WILDCARD_RUN);
    } else if (ch === '?') tokens.push((c) => c !== '/');
    else if (ch === '[' && i < lastClose) {
      const j = alt.indexOf(']', i + 1);
      const body = alt.slice(i + 1, j);
      const re = new RegExp('[' + (body.startsWith('!') ? '^' + body.slice(1) : body).replace(/\\/g, '\\\\') + ']');
      tokens.push((c) => re.test(c));
      grepGlobSteps += j - i;
      i = j;
    } else tokens.push((c) => c === ch);
  }
  return tokens;
}

// Do the tokens match the whole of `name`, a probe name (it holds no `/`)?
// `reached` is each position the tokens so far can end at, in rising order. No
// position is visited twice for one token, so nothing is tried again (#7983).
function globTokensMatch(tokens, name) {
  let reached = [0];
  for (const token of tokens) {
    const next = [];
    if (token === WILDCARD_RUN) {
      for (let p = reached[0]; p <= name.length; p++) next.push(p);
      grepGlobSteps += next.length;
    } else {
      for (const p of reached) if (p < name.length && token(name[p])) next.push(p + 1);
      grepGlobSteps += reached.length;
    }
    if (next.length === 0) return false;
    reached = next;
  }
  return reached[reached.length - 1] === name.length;
}

// Does this single alternative select any secret name? (See header.)
function globAltSelectsSecret(alt) {
  if (alt === '') return false;
  if (/^[*?]+$/.test(alt)) return false; // pure wildcard: equivalent to no glob
  const wild = alt.search(/[*?[]/);
  const lit = wild === -1 ? alt : alt.slice(0, wild);
  // #4580: when there is no wildcard, `alt` (== `lit`) is a WHOLE literal
  // filename, so classify it exactly the same way Read/Bash do (by its
  // FINAL extension, via isSecretBasename) rather than by a `.env.`-prefix
  // heuristic — that heuristic mis-blocked multi-dot templates like
  // `.env.local.example`. When a wildcard IS present, `lit` is only a
  // PARTIAL literal prefix (`.env.local.exam*` can still select
  // `.env.local`), which cannot be classified exactly, so the original
  // conservative prefix rule stays.
  if (wild === -1) {
    if (isSecretBasename(lit)) return true;
  } else if (lit.startsWith('.env.')) {
    return true;
  }
  if (lit !== '' && ('.env.'.startsWith(lit) || '.secrets'.startsWith(lit))) return true;
  let tokens;
  try {
    tokens = globTokens(alt);
  } catch {
    return true; // an unparsable class — Grep would reject it too; deny is the safe side
  }
  return GLOB_PROBES.some((probe) => globTokensMatch(tokens, probe));
}

// classifyGrepGlob, with a glob of so many brace groups that expanding them
// overflows the stack denied as `glob-too-complex`.
function grepGlobVerdict(glob) {
  try {
    return classifyGrepGlob(glob);
  } catch (e) {
    if (e instanceof RangeError) return 'glob-too-complex';
    throw e;
  }
}

// Returns null (allowed), 'secret-read', or 'glob-too-complex'.
function classifyGrepGlob(glob) {
  // Segment via the SAME `lastSegment` helper Read/Bash use (namesSecret),
  // rather than a hand-rolled forward-slash-only split — the two used to
  // diverge on a backslash-bearing glob (`config\.env`), which `lastSegment`
  // reduces to `.env` but a `/`-only split left untouched, letting it escape
  // this arm's predicate while Read/Bash still blocked it.
  // Case-fold the last segment (GLOB_PROBES are lower case) so `.ENV*` and
  // `*.ENV` select the secret namespace on case-insensitive filesystems.
  const segment = lastSegment(glob).toLowerCase();
  const alts = expandBraces(segment);
  if (alts === null) return 'glob-too-complex';
  return alts.some(globAltSelectsSecret) ? 'secret-read' : null;
}

// ---------------------------------------------------------------------------
// Bash command scan — dollar-quoting (`$'…'`, `$"…"`)
// ---------------------------------------------------------------------------

// #5255: dollar-quoting is read four ways, and which one applies depends on
// the shell that runs the text, which a hook cannot see (zsh is the Bash
// tool's shell on macOS; dash is `sh` on Debian and Ubuntu, and so a `sh -c`
// body there):
//   bash  `$'…'` is ANSI-C quoting — a backslash escapes the next character,
//         so `\'` does not close the span — and the word is the decoded value
//         (`$'.e\x6ev'` is `.env`); `$"…"` is `"…"`.
//   zsh   the same span end, but its own decoding (decodeAnsiCZsh): an unknown
//         escape drops its backslash (`$'.env.\local'` is `.env.local`), a
//         bare `\x` or `\u` is a NUL that cuts the argument (`$'.env\u'` is
//         `.env`), and it decodes heredoc tags, so a tag can end the heredoc
//         on a different line; `$"…"` is `$` and `"…"`. And a run of `$`
//         before `'` always ends in a `$'` opener: `$$'x'` is the PID and a
//         span, where bash reads the PID and a plain 'x' (opensAnsiC); after
//         an even run only `\\` and `\'` are escapes in it, though the zsh
//         reading decodes it in full (opensAnsiC). In `$(( ))`, `(( ))` and
//         `$[ ]` a quote is not one (zshMathEnd).
//   dash  `$` is a literal and the quote after it a plain one, and a run of
//         `$` pairs left to right as bash's does: `$${` is the PID and a `{`.
//   plain the scan as it was before #5255: dash's quoting, but a run is not
//         paired, so `$${` opens a `${…}` at its second `$`.
// Each reading hides what another runs:
//   echo $'x\'y'; cat .env          bash and zsh run `cat .env`; dash's and the
//                                   plain reading see a quote that never closes
//   echo $'x\'; cat .env; echo '\'  dash runs `cat .env`; the ANSI-C readings
//                                   see one quoted word
//   echo $${$'\''}'; cat .env       dash runs `cat .env`; the other three see
//                                   a quote that never closes
// So a command holding either form is scanned under all four and denied on
// any (findSecretRead). The plain reading is the scan as it was before #5255,
// but for a brace in a heredoc tag, which is read both ways (heredocBraceTags),
// so nothing it denied can become allowed. Every scanner below takes `reading`:
// false for the plain reading, or the shell whose reading it is doing —
// 'bash' or 'zsh', which have ANSI-C quoting, or 'dash', which does not.
// Not reached: the word text inside `${…}` is not scanned, so a `$'…'` there is
// not decoded (the `$VAR` indirection gap in the header) — the readings other
// than the plain one read a `${…}` on past a `}` inside a quote, a span, a
// `$( )`, `<( )` or backticks, also within "…", and once it closes scan the
// commands of those last three (ansiCBraceClose). Comments are not read in a
// `$( )`, on any reading: where the shell's grammar outruns that (a `#`
// comment or a `case` pattern's `)` in a `$( )` in a `${…}`) they can end one
// later than the shell does, so the scan is run again with that reader off,
// and its verdict stands (readAsBefore). A command nested deeper than
// MAX_NESTING_DEPTH is not scanned: it is denied as `nesting-too-deep` (#6136). Several thousand levels of `$( )`
// overflow the parser's stack; that fails closed, as `command-too-complex` (findSecretRead). A heredoc tag
// word inside `$( )` holding a `${…}`, `$(…)`, backtick or bare carriage
// return is read by the span-unaware path, so its end can differ from the
// shell's. bash 3.2 (`/bin/bash` on macOS) is not modelled: it has no `\u` /
// `\U` and reads `\c` differently, and on 4,000 generated spans every value
// where it differed from 5.2 still held a backslash or a control byte, which
// no protected name contains.

// The index past the `\<newline>` continuations at `j`: the one place that skips them, shared by
// dollarRun and dollarParenAt (which must not read a whole run at each `$` of the plain reading).
function afterContinuations(str, j) {
  while (str[j] === '\\' && str[j + 1] === '\n') j += 2;
  return j;
}

// `text` without its `\<newline>` continuations; a `\\` pair is kept whole, so `\\<newline>` keeps its newline.
function joinContinuations(text) {
  let out = '';
  for (let k = 0; k < text.length; k++) {
    if (text[k] === '\\' && text[k + 1] === '\n') { k++; continue; }
    if (text[k] === '\\' && text[k + 1] === '\\') out += text[k++];
    out += text[k];
  }
  return out;
}

// The run of `$` starting at `i`: `end` is the index just past it, `last` the
// index of its last `$`, `atQuote` whether a quote follows, and `owned`
// whether a `$` opens that quote. `$$` is the PID and pairs left to right, so
// only an odd `$` left over owns the quote: `$$'x'` is the PID and a plain
// 'x', `$$$'x'` is the PID and `$'x'`. That is bash's and dash's pairing;
// zsh's differs before `'` (opensAnsiC). bash's pairing also decides `{` and
// `(` after a run — `$${` is the PID and a `{` — where zsh's lexer opens a
// `${…}` after any run (tokenize).
// Callers consume the whole run in one step — a megabyte of `$` is read once,
// not once per character.
function dollarRun(str, i) {
  let end = i;
  let last = i;
  let dollars = 0;
  // bash removes `\<newline>` line continuations before it tokenizes, so one
  // does not break a run of `$`: `$\<newline>$'x'` is `$$'x'` to bash, a PID
  // and a plain quote, not ANSI-C quoting. So the run's text is `dollars`
  // `$` characters, never `str.slice(i, end)`, and a caller that does not
  // consume the whole run stops on `last`, never on `end - 1`, which can be
  // the newline of a continuation (`cat $$\<newline> .env` is `cat $$ .env`).
  for (;;) {
    if (str[end] === '$') { dollars++; last = end; end++; continue; }
    const past = afterContinuations(str, end);
    if (past === end) break;
    end = past;
  }
  const atQuote = str[end] === "'" || str[end] === '"';
  return { end, last, dollars, atQuote, owned: atQuote && dollars % 2 === 1 };
}

// Whether the run's last `$` belongs to the quote after it, under the reading
// `shell`: always for `$'…'`, and for `$"…"` only in bash — zsh keeps the `$`.
// Never under dash's, which has no dollar-quoting.
function ownsQuote(run, str, shell) {
  return shell !== 'dash' && run.owned && (str[run.end] === "'" || shell === 'bash');
}

// Whether the `'` after the run opens a `$'…'` span under the reading `shell`.
// bash pairs the run left to right, so only an odd run does. zsh opens one
// after any run, so `echo $$'\''; cat .env` runs the read under zsh, but after
// an even run it takes only `\\` and `\'` as escapes: `$$'\x41'` is the PID
// and `\x41`, `$$$'\x41'` the PID and `A` (zsh 5.9; a heredoc tag after an
// even run is decoded in full). The zsh reading decodes the span in full
// there too: the bash reading takes the same text as a plain quote, whose
// value is zsh's but for those two escapes. dash never does.
function opensAnsiC(run, str, shell) {
  return str[run.end] === "'" && shell !== 'dash' && (shell === 'zsh' ? run.dollars > 0 : run.owned);
}

// A run of 2+ `$` at `i` inside "…" under any reading but the plain one, or
// null.
// bash, zsh and dash all pair it left to right there: `"$$(x)"` is the PID
// and `(x)`, and `"$$$(…)"` the PID and a `$(…)`. So the "…" ends at its own
// `"`: zsh and dash run `echo "$$(" ; cat .env`, and bash, whose expansion of
// that word fails, drops the rest of its line but runs the next one, so
// `echo $${"$$("` then a newline and `cat .env` runs the read in bash too.
// Returns the PIDs' text and where reading resumes: past an even run, or on
// an odd run's last `$`, for the `$(` test after it.
function quotedRun(str, i) {
  const run = dollarRun(str, i);
  if (run.dollars < 2) return null;
  const odd = run.dollars % 2 === 1;
  return { text: '$'.repeat(odd ? run.dollars - 1 : run.dollars), next: odd ? run.last : run.end };
}

// #5945: the index of the `(` of a `$(` whose `$` is at str[i], or -1. bash and dash delete
// a `\<newline>` before they read a token, so `$\<newline>(` opens a substitution inside "…"
// and an unquoted heredoc body (`echo "$\<newline>(cat .env)"` runs the read). zsh opens it
// in a body but keeps it as text inside "…" (`inQuotes`), so its reading takes only an
// adjacent `(` there. A caller under a shell reading has paired its `$` run already; the
// plain reading has not, so there a `$` straight after another is a PID's and a
// continuation after it opens nothing (`"$$\<newline>(x)"`).
function dollarParenAt(str, i, reading, inQuotes) {
  if (str[i] !== '$') return -1;
  const j = inQuotes && reading === 'zsh' ? i + 1 : afterContinuations(str, i + 1);
  if (str[j] !== '(') return -1;
  if (reading || j === i + 1) return j;
  let k = i - 1;
  while (k > 0 && str[k] === '\n' && str[k - 1] === '\\') k -= 2;
  return str[k] === '$' ? -1 : j;
}

// Index of the `'` closing a `$'…'` span whose opening quote is at `i`, or -1
// when it never closes. A backslash escapes the next character, so `\'` and
// `\\` never close the span. The one definition of where a span ends, shared
// by tokenize, findParenClose and readHeredocTag.
function ansiCQuoteEnd(str, i) {
  i++;
  while (i < str.length && str[i] !== "'") i += str[i] === '\\' ? 2 : 1;
  return i < str.length ? i : -1;
}

// Index of the `}` closing a `${` opened just before `i`, under the reading
// `shell`, or -1 when none does. `inDq` is set for a `${…}` inside "…". The
// shells read quoting inside `${…}`, so a `}` inside "…", a `$( )`, `<( )`
// or backticks, or after a backslash, does not end it, nor one inside '…' or
// a `$'…'` span: the `'` closing a plain quote opens no span, so `${x#'$'}`
// ends at its own `}` and `cat $'.env'` after it is read. Within "…" a `'`
// is a quote to bash, to dash only after a pattern operator (`#`, `##`, `%`,
// `%%`), and text to zsh: `"${x:-'}'}"` ends at the first `}` in dash and
// zsh, where bash reads on (bracePatternOp). A `${` inside is read the same
// way, by its own operator, and a `$(` opens a substitution, each after a run
// of `$` paired as the reading pairs one (tokenize), except that zsh opens a
// `${` after any run outside "…". bash also skips a `<( )` or `>( )` within
// "…" whole, and can run it there. The commands of each `$( )`, `<( )` and
// backtick span inside go to `nested`, when given: the shell runs them when
// it expands the `${…}` (`echo ${x:-`cat .env`}`); tokenize keeps them only
// when the `${…}` closes. The rest of its text is not scanned
// (`cat ${x:-.env}` is the `$VAR` gap in the header). The shell runs nothing
// from a line whose `${` never closes, and one reading's shell can fail where
// another's runs (dash has no `$'…'`), so tokenize then ends the `${…}` at
// its first `}`, as the plain reading does, rather than read the rest of the
// line as its text: a read after it is seen.
// The end of a backtick span whose opener is just before `from`: the first backtick that is not escaped, or -1.
// Inside backticks a backslash escapes the next character, so a nested pair is written \`...\` (#6136).
function backtickEnd(str, from) {
  for (let i = from; i < str.length; i++) {
    if (str[i] === '\\') i++;
    else if (str[i] === '`') return i;
  }
  return -1;
}

// The body a backtick span holds as the shell runs it: `\\`, `\`` and `\$` lose their backslash, and so does `\"` when the
// span is inside a double-quoted string (#6433: ``echo "`cat \".env\"`"`` runs `cat ".env"`, which reads `.env`).
function backtickBody(text, inDq) {
  if (text.indexOf('\\') === -1) return text;
  return inDq ? text.replace(/\\([\\`$"])/g, '$1') : text.replace(/\\([\\`$])/g, '$1');
}

// Queues a backtick span's body for scanning. The shells drop its line continuations, those in single quotes too, before
// they strip the backslashes, so a body holding one is queued a second time read in that order (#7444: a `\\\<newline>`
// before `\\$(`, or `cat '.e\<newline>nv'`). The first text stays: zsh runs some reads that only it shows.
function pushBacktickBody(nested, raw, inDq) {
  const body = backtickBody(raw, inDq);
  nested.push(body);
  if (!raw.includes('\\\n')) return;
  const joined = backtickBody(joinContinuations(raw), inDq);
  if (joined !== body) nested.push(joined);
}

function ansiCBraceClose(str, i, shell, nested, inDq) {
  if (asBefore) return ansiCBraceCloseBefore(str, i, shell);
  const quotes = !inDq || shell === 'bash' || (shell === 'dash' && bracePatternOp(str, i));
  const span = (from, to) => { if (nested) nested.push(str.slice(from, to)); return to + 1; };
  let read = i;
  while (i < str.length) {
    chargeReader(i + 1 - read);
    read = i + 1;
    const ch = str[i];
    if (ch === '}') {
      return i;
    } else if (ch === '\\') {
      i += 2;
    } else if (ch === '`') {
      const j = backtickEnd(str, i + 1);
      if (j === -1) return unclosed(str, read);
      if (nested) pushBacktickBody(nested, str.slice(i + 1, j), inDq);
      i = j + 1;
    } else if (ch === "'" && quotes) {
      const j = str.indexOf(ch, i + 1);
      if (j === -1) return unclosed(str, read);
      i = j + 1;
    } else if (ch === '"') {
      const j = doubleQuoteEnd(str, i + 1, shell, nested);
      if (j >= str.length) return unclosed(str, read);
      i = j + 1;
    } else if ((ch === '<' || ch === '>') && str[i + 1] === '(' && (!inDq || shell === 'bash')) {
      const e = findParenClose(str, i + 2, shell);
      if (e >= str.length) return unclosed(str, read);
      i = span(i + 2, e);
    } else if (ch !== '$') {
      i++;
    } else {
      const run = dollarRun(str, i);
      const math = str[run.end] === '[' ? zshMathEnd(str, run.end, shell) : -1;
      if (math !== -1) {
        if (nested) collectSubstitutions(str.slice(run.end + 1, math), nested, shell);
        i = math + 1;
      } else if (quotes && opensAnsiC(run, str, shell)) {
        const end = ansiCQuoteEnd(str, run.end);
        if (end === -1) return unclosed(str, read);
        i = end + 1;
      } else if (run.dollars % 2 === 1 && str[run.end] === '(') {
        const e = findParenClose(str, run.end + 1, shell);
        if (e >= str.length) return unclosed(str, read);
        i = span(run.end + 1, e);
      } else if ((run.dollars % 2 === 1 || (shell === 'zsh' && !inDq)) && str[run.end] === '{') {
        const e = ansiCBraceClose(str, run.end + 1, shell, nested, inDq);
        if (e === -1) return unclosed(str, read);
        i = e + 1;
      } else {
        i = run.end; // a quote or `$"…"` after the run: the branches above read it
      }
    }
  }
  return unclosed(str, read);
}

// The simple end of a `${…}`, for readAsBefore:
// it skips only `$'…'` spans, and a span that never closes ends at the next `}`.
function ansiCBraceCloseBefore(str, i, shell) {
  while (i < str.length && str[i] !== '}') {
    if (str[i] !== '$') { i++; continue; }
    const run = dollarRun(str, i);
    if (opensAnsiC(run, str, shell)) {
      const end = ansiCQuoteEnd(str, run.end);
      if (end === -1) return str.indexOf('}', i);
      i = end + 1;
    } else {
      i = run.end;
    }
  }
  return i < str.length ? i : -1;
}

// Whether the `${…}` whose text starts at `i` removes a pattern: its name
// (dash has no arrays, so no subscript), then `#` or `%` (`${x#…}`,
// `${x%%…}`; `${#x}` is a length). dash removes a line continuation before it
// reads any of it, so `${x\<newline>%…` removes a pattern too.
function bracePatternOp(str, i) {
  const skip = (p) => { while (str[p] === '\\' && str[p + 1] === '\n') p += 2; return p; };
  const next = (p, re) => { while (p < str.length && re.test(str[p])) p = skip(p + 1); return p; };
  const start = skip(i);
  const ch = str[start] || '';
  let end;
  if (/[A-Za-z_]/.test(ch)) end = next(start, /[A-Za-z0-9_]/);
  else if (/[0-9]/.test(ch)) end = next(start, /[0-9]/);
  else if (ch !== '' && '@*#?$!-'.includes(ch)) end = skip(start + 1);
  else return false;
  return str[end] === '#' || str[end] === '%';
}

// The index of the `{` of a `${` at `i` inside "…", or -1: bash and dash remove
// a line continuation first, so `"$\<newline>{x}"` is `"${x}"`. zsh keeps it as
// text there.
function quotedBraceOpen(str, i, shell) {
  if (str[i + 1] === '{') return i + 1;
  if (shell === 'zsh') return -1;
  const run = dollarRun(str, i);
  return run.dollars === 1 && str[run.end] === '{' ? run.end : -1;
}

// The readings a command holding dollar-quoting, or a run of `$` before `{`
// or `(`, is scanned under before the plain one (findSecretRead).
const READINGS = ['bash', 'zsh', 'dash'];

// Single-character escapes of bash's `$'…'`, as byte values.
const ANSI_C_ESCAPES = new Map([
  ['a', 0x07], ['b', 0x08], ['e', 0x1b], ['E', 0x1b], ['f', 0x0c], ['n', 0x0a], ['r', 0x0d],
  ['t', 0x09], ['v', 0x0b], ['\\', 0x5c], ["'", 0x27], ['"', 0x22], ['?', 0x3f],
].map(([ch, byte]) => [ch.charCodeAt(0), byte]));

// Bytes that are not UTF-8 decode lossily, in both readings: a U+FFFD can
// neither spell nor hide a secret name, and every ASCII byte keeps its place
// (the decoder never swallows a byte that follows a bad sequence).
const UTF8_LOSSY = new TextDecoder('utf-8', { ignoreBOM: true });

function hexDigit(byte) {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  return -1;
}

// The value `shell` ('bash' or 'zsh') gives the text between `$'` and its
// closing quote, in a UTF-8 locale, or null when it has none: the text holds a
// literal NUL (bash drops it from a script it reads and no shell can take it
// in an argument), or zsh refuses the line (below). Both readings
// are measured against the shells themselves in
// tests/fixtures/ansi-c-decode-oracle.json.
function decodeAnsiC(raw, shell) {
  if (raw.includes('\0')) return null;
  return shell === 'zsh' ? decodeAnsiCZsh(raw) : decodeAnsiCBash(raw);
}

// bash 5.2's value (ansicstr, lib/sh/strtrans.c). Works on bytes because bash
// does: `$'\xc3\xa9'` is one character, and `$'\xff'` is the byte 0xff, read
// here as U+FFFD. Escapes: the
// single characters above, `\nnn` (one to three octal digits), `\xHH`, and
// `\x{H…}` (every hex digit, the low byte kept — bash's own form since 4.3,
// not zsh's: zsh reads `\x{` as a NUL), `\uHHHH`, `\UHHHHHHHH`, `\cX`; any
// other escape keeps its backslash. A NUL ends the value while the span still
// runs to its quote, and the word goes on after it: `$'.env\0'x` is `.envx`.
function decodeAnsiCBash(raw) {
  if (!raw.includes('\\')) return raw;
  const s = Buffer.from(raw, 'utf8');
  const out = [];
  let k = 0;
  while (k < s.length) {
    let c = s[k++];
    if (c !== 0x5c || k === s.length) { out.push(c); continue; }
    c = s[k++];
    const simple = ANSI_C_ESCAPES.get(c);
    if (simple !== undefined) { out.push(simple); continue; }
    if (c >= 0x30 && c <= 0x37) {
      let v = c - 0x30;
      for (let n = 0; n < 2 && s[k] >= 0x30 && s[k] <= 0x37; n++) v = v * 8 + (s[k++] - 0x30);
      out.push(v & 0xff);
      continue;
    }
    if (c === 0x78) { // x
      if (s[k] === 0x7b) { // `\x{H…}`: every hex digit, the low byte kept
        k++;
        let v = 0;
        while (hexDigit(s[k]) !== -1) v = ((v << 4) | hexDigit(s[k++])) & 0xff;
        if (s[k] === 0x7d) k++;
        out.push(v);
        continue;
      }
      let v = 0;
      let n = 0;
      while (n < 2 && hexDigit(s[k]) !== -1) { v = v * 16 + hexDigit(s[k++]); n++; }
      if (n === 0) out.push(0x5c, c);
      else out.push(v);
      continue;
    }
    if (c === 0x75 || c === 0x55) { // u, U
      const max = c === 0x75 ? 4 : 8;
      let v = 0;
      let n = 0;
      while (n < max && hexDigit(s[k]) !== -1) { v = v * 16 + hexDigit(s[k++]); n++; }
      if (n === 0) out.push(0x5c, c);
      else out.push(...bashCodePointBytes(v));
      continue;
    }
    if (c === 0x63 && k < s.length) { // `\cX`; `\c\\` is one control character
      const x = s[k++];
      if (x === 0x5c && s[k] === 0x5c) k++;
      out.push(x === 0x3f ? 0x7f : x & 0x1f);
      continue;
    }
    out.push(0x5c, c);
  }
  const cut = out.indexOf(0);
  return UTF8_LOSSY.decode(Uint8Array.from(cut === -1 ? out : out.slice(0, cut)));
}

// The bytes bash 5.2 writes for `\u` / `\U`: the UTF-8 pattern extended to
// every value below 2^31, surrogates and values past U+10FFFF included (`\ud800`
// is ed a0 80, `\U7fffffff` six bytes), and nothing at or above 2^31.
function bashCodePointBytes(v) {
  if (v < 0x80) return [v];
  if (v >= 0x80000000) return [];
  const len = v < 0x800 ? 2 : v < 0x10000 ? 3 : v < 0x200000 ? 4 : v < 0x4000000 ? 5 : 6;
  const bytes = new Array(len);
  for (let n = len - 1; n > 0; n--) { bytes[n] = 0x80 | (v & 0x3f); v = Math.floor(v / 64); }
  bytes[0] = ((0xff00 >> len) & 0xff) | v;
  return bytes;
}

// Single-character escapes of zsh's `$'…'` that are not the character itself.
const ZSH_ANSI_C_ESCAPES = new Map([
  ['a', 0x07], ['b', 0x08], ['e', 0x1b], ['E', 0x1b], ['f', 0x0c], ['n', 0x0a], ['r', 0x0d],
  ['t', 0x09], ['v', 0x0b],
].map(([ch, byte]) => [ch.charCodeAt(0), byte]));

// zsh 5.9's value (getkeystring with GETKEYS_DOLLARS_QUOTE, Src/utils.c), or
// null for a code point zsh cannot encode (a surrogate, or past U+10FFFF): zsh
// stops the line at that word, after running the commands before it. Where
// it differs from bash: any other escape drops its backslash (`\.` is `.`,
// `\c` is `c`, `\8` is `8`); `\x` and an octal escape are read by zstrtol
// over a three-byte window, so `\x` skips blanks and takes a sign before up
// to two hex digits and `\x` with none (or `\x{`) is a NUL; `\u` / `\U` with
// no digit is a NUL; `\M` and `\C` (the dash after them optional) set the meta
// bit and mask the control bits of the next character written, `\C-?` being
// DEL. The value keeps its NULs: a command gets the word cut at the first one
// (tokenize), a heredoc tag keeps it. Bytes that are not UTF-8 decode lossily,
// as bash's do.
function decodeAnsiCZsh(raw) {
  if (!raw.includes('\\')) return raw;
  const s = Buffer.from(raw, 'utf8');
  const out = [];
  let meta = 0; // 2: `\M` written after `\C`, applied first
  let control = 0;
  const modify = () => {
    const t = out.length - 1;
    if (meta === 2) { out[t] |= 0x80; meta = 0; }
    if (control) { out[t] = out[t] === 0x3f ? 0x7f : out[t] & 0x9f; control = 0; }
    if (meta) { out[t] |= 0x80; meta = 0; }
  };
  let k = 0;
  while (k < s.length) {
    const c = s[k++];
    if (c !== 0x5c || k === s.length) { out.push(c); modify(); continue; }
    const e = s[k++];
    const simple = ZSH_ANSI_C_ESCAPES.get(e);
    if (simple !== undefined) { out.push(simple); modify(); continue; }
    if (e === 0x4d || e === 0x43) { // M, C
      if (s[k] === 0x2d) k++;
      if (e === 0x4d) meta = 1 + control;
      else control = 1;
      continue;
    }
    if (e === 0x75 || e === 0x55) { // u, U
      const max = e === 0x75 ? 4 : 8;
      let v = 0;
      let n = 0;
      while (n < max && hexDigit(s[k]) !== -1) { v = v * 16 + hexDigit(s[k++]); n++; }
      if (v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff)) return null; // "character not in range"
      out.push(...Buffer.from(String.fromCodePoint(v), 'utf8'));
      continue; // a pending `\M` / `\C` waits for the next character
    }
    if ((e >= 0x30 && e <= 0x37) || e === 0x78) { // octal digit, x
      const hex = e === 0x78;
      let p = hex ? k : k - 1;
      const stop = Math.min(k + 2, s.length);
      while (p < stop && (s[p] === 0x20 || s[p] === 0x09 || s[p] === 0x0a)) p++;
      let neg = false;
      if (p < stop && (s[p] === 0x2d || s[p] === 0x2b)) { neg = s[p] === 0x2d; p++; }
      let v = 0;
      for (; p < stop; p++) {
        const d = hex ? hexDigit(s[p]) : (s[p] >= 0x30 && s[p] <= 0x37 ? s[p] - 0x30 : -1);
        if (d === -1) break;
        v = v * (hex ? 16 : 8) + d;
      }
      k = p;
      out.push((neg ? -v : v) & 0xff);
      modify();
      continue;
    }
    out.push(e);
    modify();
  }
  return UTF8_LOSSY.decode(Uint8Array.from(out));
}

// A shell metacharacter that ends a heredoc TAG word (ansiCTagWord). Not `\r`,
// which bash keeps inside the word, and spelled out rather than `\s`, which
// also matches a no-break space the shell keeps.
const TAG_WORD_END_RE = /[ \t\n;&|<>()]/;

// The start of a `$'…'` word, bounded, for the block payload's `path`.
function quoteExcerpt(str, i) {
  return str.length - i > 40 ? `${str.slice(i, i + 40)}…` : str.slice(i);
}

// ---------------------------------------------------------------------------
// Bash command scan — pass 1: tokenizer
// ---------------------------------------------------------------------------

// #6899: the texts tokenize queued because a nested `${…}` closes later than its first `}`. Such a text is the command
// as a shell that ends the word at the first `}` reads it, so it is tokenized with that close throughout (no later-close
// retry, no further queueing): the chain of remainders then has length one, not one per shape. Cleared with each command.
const firstBraceTexts = new Set();
// How far past `${` the later close of a nested expansion is looked for (#6899).
const NESTED_CLOSE_WINDOW = 2048;
// The reader steps one tokenize call may spend on those looks, apart from the readers' own budget.
const NESTED_CLOSE_STEPS = 262144;

// Which reading of a heredoc the scan is making (#5513). The guard scans a command that
// opens a heredoc under every reading below and denies if any of them finds a secret read
// (see findSecretReadUnderOtherReadings), so a change of reading can add a denial but
// never remove one.
//  - heredocBodiesSkippedInSpans: bash 5 skips the bodies of heredocs opened inside a
//    `$( )` span when it looks for the closing `)`; bash 3.2.57 (still `/bin/bash` on
//    macOS) does not, so a `)` on a body line closes the substitution and the rest of
//    that line runs as the OUTER command.
//  - heredocTagsAsWords: an unquoted tag is a bash word (a CR and a substitution belong
//    to it). false is the earlier reading, where the tag stopped at any whitespace and at
//    `(`: kept as a reading so nothing the guard denied before is allowed now.
//  - heredocBraceTags: a `{` or `}` where a tag is due is the tag, and a `${` there is its
//    text to dash and the plain reading, since a tag is not expanded. false is the earlier
//    reading, where the brace was a group and the `${` an expansion. A command that met
//    such a tag at any depth (braceTagRead) is scanned that way too, so nothing it denied
//    is allowed. The flag is per command, so findSecretRead keeps it through a pass.
let heredocBodiesSkippedInSpans = true;
let heredocTagsAsWords = true;
let heredocBraceTags = true;
//  - heredocJoinsLines: in an unquoted body bash joins a line ending in an odd run of `\` to the next before it looks
//    for the tag, so `x\` then `EOF` is body (second security review of #6408). Off is the reading before it.
let heredocJoinsLines = false;
//  - heredocPrefixEnds (#6584): bash 5.2 and 5.3 end the body of a heredoc opened inside a `$( )` /
//    `<( )` span at a line that STARTS with the delimiter and run the rest of that line; the
//    whole-line reading (false) is bash 3.2's, and the top level's in every reading. Only the
//    scan of a substitution body (tokenizingSpanBody) uses it, and it runs as one more pass of
//    findSecretReadUnderOtherReadings, so it can only add a denial. The span readers keep the
//    whole-line rule: a span they close too late is scanned whole, and its body is read here.
let heredocPrefixEnds = false;
let tokenizingSpanBody = false;
// Substitution bodies the current scan has handed to the recursive scan (strings, by value).
const spanBodies = new Set();
// #6116: set for one further pass that reads `((…))` and `$[…]` as arithmetic, where `<<` is a shift.
let arithmeticReading = false;
let braceTagRead = false;
let inHeredocPass = false;
// #5515: heredocs opened inside a `$( )` / `<( )` that closed before any newline are still waiting for their bodies,
// which bash reads at the next newline of the enclosing input (`echo $(cat <<EOF) x`, then the body lines). The span
// reader hands them over here and tokenize takes them into its own pending list, so that newline consumes them.
// One queue for the whole parse, in textual order, as bash keeps one: a newline inside any span consumes all of it.
// Only the first reading uses it (orphanBodies); every other reading keeps the span-local list the guard had before #5515,
// and one more pass runs under that earlier reading, so nothing it denied is allowed now (the queue only adds denials).
let orphanHeredocs = [];
let orphanBodies = true;
// Set when tokenize took a heredoc a span left waiting (a real orphan), so the no-queue reading runs for exactly the commands
// whose verdict the queue can change, whether or not they hold a literal `<<` (a nested body can spell it `<''<`:
// `eval '$(cat <''<B)` then `cat .env'`). A heredoc consumed inside its own span (`$(cat <<EOF` … `EOF` … `)`) is no orphan,
// so a commit message heredoc costs one scan, as before.
let orphanQueued = false;

// findParenClose for a `$( )` inside a heredoc delimiter word: the word is taken literally (and under the earlier reading the
// span is no one's orphan either), so a heredoc opened inside it waits for nothing and must not join the queue
// (`cat <<A$(:<<B)` then `A` ends the one heredoc; B's body is not read).
function findTagSpanClose(str, i, reading) {
  const queue = orphanHeredocs;
  orphanHeredocs = [];
  try {
    return findParenClose(str, i, reading);
  } finally {
    orphanHeredocs = queue;
  }
}

// Index just past the newline at `i`. A heredoc opened inside a nested `$( )`
// that closed before its body began is an orphan: bash reads its body from
// the lines after the next newline, wherever that newline falls — in the span
// around it, a sibling span or a quoted string. Every reader below steps over
// a newline through here, so those lines are passed over by whichever one
// reaches them. `ctx.orphans` is that list, shared by the nested readers of
// one findParenClose call. It is only ever appended to, or replaced here by a
// new empty one, which is what lets a read-ahead be undone by truncating.
function afterNewline(str, i, ctx) {
  if (ctx.orphans.length === 0) return i + 1;
  const end = consumeHeredocBodies(str, i + 1, ctx.orphans).end;
  ctx.orphans = [];
  return end;
}

// Index just past the quoted span that starts at `i` — a backslash pair, a
// '…' or "…" string (the `$( )` and backtick bodies inside "…" skipped whole)
// or a backtick span — or -1 when `str[i]` starts none.
function skipQuoted(str, i, ctx) {
  const ch = str[i];
  if (ch === '\\') return i + 2;
  // Under the bash and zsh readings a `$'…'` span is one quoted part, ended where
  // tokenize ends it (ansiCQuoteEnd), so its `\'` and a `)` in it close nothing. A run
  // of `$` is read once, from wherever it is first met: its first `$`, or the one after
  // an escaped `\$`, which starts a run of its own (`\$$'x'` is `$` and `$'x'`). A `$`
  // inside a run already read is not read again (ctx.runFrom, ctx.runEnd), so a run
  // broken by line continuations costs its length, not its square.
  if (ch === '$' && ctx.reading && !(i > ctx.runFrom && i < ctx.runEnd)) {
    const run = dollarRun(str, i);
    spanStep(run.end - i);
    ctx.runFrom = i;
    ctx.runEnd = run.end;
    if (opensAnsiC(run, str, ctx.reading)) {
      const end = ansiCQuoteEnd(str, run.end);
      const to = end === -1 ? str.length : end + 1;
      spanStep(to - run.end);
      return to;
    }
  }
  if (ch === "'" || ch === '`') {
    i++;
    while (i < str.length && str[i] !== ch) {
      spanStep(1);
      i = str[i] === '\n' ? afterNewline(str, i, ctx) : i + 1;
    }
    return i + 1;
  }
  if (ch === '"') {
    i++;
    while (i < str.length && str[i] !== '"') {
      spanStep(1);
      if (str[i] === '\\') { i += 2; continue; }
      const open = dollarParenAt(str, i, ctx.reading, true);
      if (open !== -1) { i = readParenClose(str, open + 1, ctx) + 1; continue; }
      if (str[i] === '`') { i = skipQuoted(str, i, ctx); continue; }
      i = str[i] === '\n' ? afterNewline(str, i, ctx) : i + 1;
    }
    return i + 1;
  }
  return -1;
}

// Index of the `}` closing a `${` opened just before `i`, or str.length when
// unterminated. The first unquoted `}` closes it; a nested `${` or `$(` is
// skipped whole.
function findBraceClose(str, i, ctx) {
  descend(ctx);
  while (i < str.length) {
    spanStep(1);
    const q = skipQuoted(str, i, ctx);
    if (q !== -1) { i = q; continue; }
    const open = dollarParenAt(str, i, ctx.reading, false);
    if (open !== -1) { i = readParenClose(str, open + 1, ctx) + 1; continue; }
    if (str[i] === '$' && str[i + 1] === '{') { i = findBraceClose(str, i + 2, ctx) + 1; continue; }
    if (str[i] === '}') break;
    i = str[i] === '\n' ? afterNewline(str, i, ctx) : i + 1;
  }
  ctx.depth--;
  return Math.min(i, str.length);
}

// Index of the `)` matching a `(` opened just before `i` by counting parens
// alone, or str.length when unterminated: the reading bash gives text that is
// not a command list — an arithmetic expression, an extended-glob group, or
// an array literal (`words` set: its elements are shell words, so a `#`
// starts a comment, `<( )` is a span of its own, and a newline starts the body
// of a heredoc the span around it has waiting, `pending`). Quoted spans,
// `${ }` and `$( )` are skipped whole.
function findPlainParenClose(str, i, words, ctx, pending) {
  let depth = 1;
  let wordStart = true;
  while (i < str.length) {
    spanStep(1);
    // bash deletes a backslash-newline here too, so a `#` after one starts a word.
    if (words && str[i] === '\\' && str[i + 1] === '\n') { i += 2; continue; }
    const q = skipQuoted(str, i, ctx);
    if (q !== -1) { i = q; wordStart = false; continue; }
    const ch = str[i];
    if (ch === '$' && str[i + 1] === '(') { i = readParenClose(str, i + 2, ctx) + 1; wordStart = false; continue; }
    if (ch === '$' && str[i + 1] === '{') { i = findBraceClose(str, i + 2, ctx) + 1; wordStart = false; continue; }
    if (words && (ch === '<' || ch === '>') && str[i + 1] === '(') { i = readParenClose(str, i + 2, ctx) + 1; wordStart = false; continue; }
    if (words && ch === '#' && wordStart) {
      const j = str.indexOf('\n', i);
      i = j === -1 ? str.length : j;
      continue;
    }
    if (ch === '\n') {
      i = afterNewline(str, i, ctx);
      if (pending && pending.length) {
        i = consumeHeredocBodies(str, i, pending).end;
        pending.length = 0;
      }
      wordStart = true;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    wordStart = ch === ' ' || ch === '\t' || ch === '(';
    i++;
  }
  return str.length;
}

// Tokens after which a command can start, so a `case` read there is the
// keyword; anywhere else it is an ordinary word. This is bash's rule for where
// a word is reserved, less the places its grammar then rejects a new command.
// Reserved words are named by their own text. `word` is any other word,
// `redir` a redirection operator, `arith` a `(( ))` command, `pat)` the paren
// that ends a case pattern, `fn()` the parens of a function definition, and
// `sub)` the paren that closes a subshell.
const RESERVED_WORD_FOLLOWS = new Set([
  'start', '\n', ';', '&', '&&', '|', '|&', '||', '(', 'pat)', 'fn()', '{', '}', '!', ']]', 'arith',
  'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'esac',
  'time', 'time -p', 'time --', 'coproc',
]);
// After a subshell closes, only a word that continues the construct around it
// is reserved: `if (a) then`, `while (a) do`, `{ (a) }`. A command cannot start
// there, so `(a) case x in y` holds no `case` command.
const SUBSHELL_FOLLOWS = new Set(['then', 'do', 'done', 'fi', 'esac', 'elif', 'else', '}']);
// `time` is reserved only where a pipeline can start, so not after `|`.
const TIME_FOLLOWS = new Set([
  '&', '&&', '||', '(', 'pat)', '{', '!', 'if', 'then', 'else', 'elif', 'while', 'until', 'do',
  'time', 'time -p', 'time --',
]);
// Reserved words that need no handling beyond being recorded as the last token.
const PLAIN_RESERVED = new Set(['!', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'for', 'select', 'function', 'coproc']);

// Deciding whether `((` opens an arithmetic command reads ahead over text the
// scan then reads again. This caps the total, and no read-ahead starts inside
// another, so neither a run of `((` nor a nest of them can make one command
// quadratic; where it does not read ahead, `((` is read as two subshells.
// scanByGrammar refills it before each scan, so no scan reads `((` with
// what an earlier one left: one hook run makes several.
let probeBudget = MAX_COMMAND_LENGTH;

// Iterations of the span readers' loops, summed over the process: the work
// the tests hold linear in the length of a command (module.exports).
let spanReaderSteps = 0;

// One step of the span readers: counted for the tests (spanReaderSteps), and charged to
// the command's readerSteps like the readings' own readers, so the one budget
// scanBashCommand sets bounds this work too (#5285).
function spanStep(n) {
  spanReaderSteps += n;
  chargeReader(n);
}

// The readers recurse once per nested `$( )`, `<( )` or `${ }`. Past this many
// levels of one context they stop, and the grammar scan, which cannot finish, ends as
// `command-too-complex`. A heredoc tag starts a new context, so the limit does not run
// across tags, and a run of tags is stopped by the stack. On a nest of spans the limit
// sits well below where Node's stack runs out (about 1,600 levels on the costliest
// shape), so there the verdict does not depend on the runtime's stack size.
const MAX_READER_DEPTH = 1000;

// One level deeper into the readers' recursion; past MAX_READER_DEPTH, the
// same RangeError a stack overflow throws. The caller steps back up with
// `ctx.depth--` when it returns.
function descend(ctx) {
  if (++ctx.depth > MAX_READER_DEPTH) throw new RangeError(`spans nested over ${MAX_READER_DEPTH} deep`);
}

// Which bash runs the command decides where a span closes, and the hook
// cannot know which one will. bash 3.2, still the /bin/bash macOS ships, counts
// parens: it ends `"$(case x in y)"; cat .env` at the pattern and runs the `cat`,
// a line bash 5 rejects whole. bash 5 closes a span where its grammar does, so a
// `case` pattern's `)` closes nothing, and `$(case x in x) cat .env;; esac)` runs
// to its last `)` (#5267).
// The Bash leg makes the scans it always made, by paren counting, with
// `closeByCount` true. Only then, and only if one of them met a span (`spanSeen`),
// does scanByGrammar scan again with it false. A hit there is a deny. Nothing that
// goes wrong there can touch a verdict the counting scans reached.
let closeByCount = true;
let spanSeen = false;

// Closes a span by bash 5's grammar, for scanByGrammar: to it a `)` is not the
// close when it sits in a quoted string, a heredoc body, a comment, a `${ }`, or
// ends a `case` pattern. Past MAX_READER_DEPTH levels of one context, or on a stack
// overflow, the readers stop and the scan cannot finish, which the readings take as
// `command-too-complex` (unfinishedBy), as scanBashByGrammar does. V8 reports some
// overflows as a SyntaxError from a regular expression; that one is rethrown as the
// RangeError the readings know, so it is never filed as a reading's bug.
// A heredoc still waiting for its body when the span closes joins #5515's queue
// (orphanHeredocs), so tokenize reads its body at the next newline
// (`echo "$(case x in x) cat <<A;; esac)"`, then the body lines). The readers
// list a nested span's heredocs before the span around it, so they join the
// queue in the order their tags end. scanByGrammar reads the command once more
// without the hand-over when one happened (grammarHanded).
let grammarHandover = true;
let grammarHanded = false;

function readSpanClose(str, i, reading) {
  const ctx = { orphans: [], depth: 0, reading };
  let at;
  try {
    at = readParenClose(str, i, ctx);
  } catch (err) {
    if (stackRanOut(err) && !(err instanceof RangeError)) throw new RangeError(err.message);
    throw err;
  }
  if (grammarHandover && orphanBodies && ctx.orphans.length > 0) {
    grammarHanded = true;
    for (const tag of ctx.orphans.sort((a, b) => a.end - b.end)) orphanHeredocs.push(tag);
  }
  return at;
}

// readSpanClose for a span inside a heredoc delimiter word (readDelimiterWord):
// the word is taken literally, so a heredoc opened in it joins no queue, as
// findTagSpanClose keeps it out of the counting scans' one.
function readTagSpanClose(str, i, reading) {
  try {
    return readParenClose(str, i, { orphans: [], depth: 0, reading });
  } catch (err) {
    if (stackRanOut(err) && !(err instanceof RangeError)) throw new RangeError(err.message);
    throw err;
  }
}

// #5945: the span of a `$((` is counted by its parens alone, so a `)` in a `#` comment or a `case`
// pattern closes it. bash 3.2 and zsh read the same text as a `$( (` subshell, where the comment or
// the pattern hides that `)` and the span runs on (`echo "$((echo a) # )<newline>cat .env)"` and
// `echo "$((case x in x) :;; esac); cat .env)"` run the read). When that reading closes later than
// the counted close `e`, its text is pushed too: either reading's denial stands. Every `$((` span
// is read both ways, as the readings differ on more than a `#`. `paren` is the `(` of the `$(`.
function pushSubshellReading(nested, str, paren, e, reading) {
  if (str[paren + 1] !== '(') return;
  const ctx = { orphans: [], depth: 0, reading };
  let at;
  try {
    descend(ctx);
    at = scanCommandParenClose(str, paren + 1, ctx);
  } catch (err) {
    if (stackRanOut(err) && !(err instanceof RangeError)) throw new RangeError(err.message);
    throw err;
  }
  if (at > e) pushParenSpan(nested, str.slice(paren + 1, at));
}

function readParenClose(str, i, ctx) {
  if (ctx.funsubs !== undefined && ctx.funsubs.has(i)) return readFunsubClose(str, i, ctx);
  descend(ctx);
  // `$((` / `<((`: this reader finds the close by counting parens alone, whether
  // the text turns out to be arithmetic or a subshell.
  const at = str[i] === '(' ? findPlainParenClose(str, i, false, ctx) : scanCommandParenClose(str, i, ctx);
  ctx.depth--;
  return at;
}

// The `}` ending the function substitution whose command starts at `i`, kept in ctx.funsubs (funsubsAsSubstitutions). When
// no `}` stands at a command's start, the first that ends a `${…}`: ksh93 runs `${ cat .env }`.
function readFunsubClose(str, i, ctx) {
  const known = ctx.funsubs.get(i);
  if (known !== -1) return known;
  descend(ctx);
  spanStep(ctx.orphans.length);
  const orphans = [...ctx.orphans];
  let at = scanCommandParenClose(str, i, ctx, true);
  if (at === -1) {
    ctx.orphans = orphans;
    at = findBraceClose(str, i, ctx);
  }
  ctx.depth--;
  ctx.funsubs.set(i, at);
  return at;
}

// #5514: the readings of an `env -S` string, declared once. The Bash path scans
// the command once per reading, in this order, and any reading's hit denies, so a
// reading can add a denial but never remove one.
//  - split: false skips the string as the option's value, so resolveCommand reads every command
//    exactly as before #5514. It runs first, on every command. A read or a launch it finds is
//    emitted at once, and so is any other denial until a split option is met; after one, the
//    other denials are held, and a later reading's read or launch outranks them (scanBashReadings).
//  - vars: 'keep' keeps `${NAME}` as written; 'drop' reads it as unset, which every env expands to nothing.
//  - escapes: 'gnu' (GNU coreutils), 'bsd' (FreeBSD and macOS: a backslash before a blank is that
//    blank) or 'uutils' (uutils coreutils, Ubuntu's env since 25.10: a backslash before a newline
//    is removed, in quotes too, and a comment ends at a newline, not the string). See splitEnvString.
//  - runs: 'always'; 'split-or-throw' once an earlier reading met a split option or a scan threw
//    before it could tell; 'split' once one was met. Every splitting reading then runs: an escape can
//    build a `${` or a backslash-blank inside a nested string, so which strings a reading reaches, and
//    what they hold, can differ from what the first saw, and no screen over them tells which to run.
const ENV_S_READINGS = Object.freeze([
  { name: 'unsplit', split: false, runs: 'always' },
  { name: 'gnu', split: true, vars: 'keep', escapes: 'gnu', runs: 'split-or-throw' },
  { name: 'bsd', split: true, vars: 'keep', escapes: 'bsd', runs: 'split' },
  { name: 'uutils', split: true, vars: 'keep', escapes: 'uutils', runs: 'split' },
  { name: 'gnu, unset ${NAME}', split: true, vars: 'drop', escapes: 'gnu', runs: 'split' },
  { name: 'bsd, unset ${NAME}', split: true, vars: 'drop', escapes: 'bsd', runs: 'split' },
  { name: 'uutils, unset ${NAME}', split: true, vars: 'drop', escapes: 'uutils', runs: 'split' },
].map((r) => Object.freeze(r)));

// The `env -S` reading the scans apply (named apart from the `reading`
// parameter the #5255 scanners take, which is a shell's): set by the Bash
// path's loop over ENV_S_READINGS and by the further reading's (ENV_S_READINGS[0], then the
// splitting readings once a split option is met), and the GNU split until then. What the scans
// report back:
//  - splitSeen: a scan met a split option, so the readings that run on 'split' run.
//  - splitTooDeep: a split string nested more than MAX_NESTING_DEPTH deep, whose
//    command is not read. The Bash path denies it as `split-string-too-deep` rather
//    than allow what it could not see.
let envSReading = ENV_S_READINGS[1];
let splitSeen = false;
let splitTooDeep = false;

// #5523: the flags below are set, alone and together, by the readings in SHELL_READINGS for
// constructs the plain reading takes differently from a shell. The readings run after the plain
// reading and #5513's passes, each under its own catch, so they can add a denial and never remove
// one; every flag is at its default in the plain reading.
//  - crIsWhitespace false: a CR is a word character, as in the shells (`<CR>#;cat x` runs a
//    command named CR-`#`, not a comment).
//  - heredocLinesJoined true: an unquoted heredoc body line ending in an odd number of
//    backslashes is joined to the next one before the terminator is looked for.
//  - zshGrouping true: zsh's `#` straight after `(` (no comment starts) and its brace group: at
//    command position (zshAtCommandPosition) `{` opens one with no blank after it (`{cat x}`),
//    and a `}` ending a word closes it.
//  - shellSpans (with dollarDollarIsAWord) true: scans the `$( )` and backtick spans bash and
//    dash run inside `$((…))`, where `#` starts no comment, and an unquoted heredoc body's spans
//    with `\`` read as a literal backtick; reads `$$` (the PID) as one unit, so a `{` after it
//    opens no `${` (`$${x; cat y` runs `cat y`).
const ZSH_GROUP_AFTER = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', 'time', 'coproc', 'always']);
// zsh command position for the token about to start: the start of the input, after a
// separator other than a group's own `}`, or after a run of unquoted reserved words,
// redirections and heredoc bodies that itself starts there (`then ! {cat x}`,
// `time {cat x}`, `2>&1 {cat x}`, `</dev/null {cat x}`, and the line after a heredoc,
// whose body token follows the newline ending its terminator line). `always` follows a
// group's `}` (`{ a } always {cat x}`). A reserved word or redirection after an ordinary
// word belongs to that command (`echo then {cat x}`, `echo >&2 {cat x}`).
// A redirection is an fd duplication (`2>&1`, one token) or an operator and its target
// word. The walk stays linear over a command: a `{` straight after an operator stops at
// once, and any other `{` either opens a group (a separator) or ends in an ordinary word,
// and the next walk stops at either.
function zshAtCommandPosition(tokens, glued) {
  let j = tokens.length - 1;
  for (;;) {
    if (j < 0) return true;
    const t = tokens[j];
    if (t.kind === 'heredoc' || (t.kind === 'op' && t.dup)
      || (t.kind === 'word' && t.quoted === 'none' && ZSH_GROUP_AFTER.has(t.text))) {
      j--;
    } else if (t.kind === 'word' && j > 0 && tokens[j - 1].kind === 'op' && !tokens[j - 1].dup) {
      j -= 2;
    } else if (glued && t.kind === 'word' && j > 0 && tokens[j - 1].quoted === 'none' && tokens[j - 1].text === 'repeat') {
      // `repeat COUNT {cmd}` (#6138): any one word counts. Glued only: to bash `repeat` may be a function and a spaced `{` its operand.
      j -= 2;
    } else if (t.kind === 'sep' && t.text === '}') {
      const next = tokens[j + 1];
      return next !== undefined && next.text === 'always';
    } else {
      return t.kind === 'sep';
    }
  }
}
// zsh's reading of the brace at str[i]: true when it opens or closes a group (tokenize emits
// it as a separator), false when it is a word character. A `{` opens one only at command
// position; a `}` closes one only while a group is open, and only where it ends a word or
// stands alone: before a blank, `;`, `&`, `|`, `)`, a redirection's `<` or `>`, or the end. The open-group count rides on the token array so that tokenize, which the
// plain reading runs, keeps next's locals and stack frame.
function zshBraceIsSeparator(str, i, tokens, hasWord) {
  const depth = tokens.zshBraceDepth || 0;
  if (str[i] === '{') {
    if (hasWord || !zshAtCommandPosition(tokens, !/\s/.test(str.charAt(i + 1)))) return false;
    tokens.zshBraceDepth = depth + 1;
    return true;
  }
  if (depth === 0 || !(i + 1 >= str.length || /[\s;&|)<>]/.test(str[i + 1]))) return false;
  tokens.zshBraceDepth = depth - 1;
  return true;
}
// Set while a #5523 reading runs: scanEachWay then scans with the plain reading alone, as before
// #5255, on the one budget (see SHELL_READINGS). The exemption's read-only check (lineIsReadOnly)
// still reads the line under #5255's readings too, so a `$'…'` span cannot hide a command from it.
let inShellReading = false;
let crIsWhitespace = true;
let heredocLinesJoined = false;
let zshGrouping = false;
let shellSpans = false;
let dollarDollarIsAWord = false;

// Index of the `)` closing a `$(` / `<(` / `>(` opened just before `i`, or
// str.length when unterminated. Quote- and heredoc-aware so a `)` inside a
// quoted string or a heredoc body never closes the span early. Under
// scanByGrammar the readers above close it instead.
// The two lines above `next`'s body add no local, so the function keeps `next`'s
// frame: the counting scans recurse through it once per nested `"$(`, and what they
// deny depends on where the stack runs out. Check it with --print-bytecode.
function findParenClose(str, i, reading) {
  if (!closeByCount) return readSpanClose(str, i, reading);
  spanSeen = true;
  if (str[i] === '(' && str[i - 2] === '$') {
    const math = zshMathEnd(str, i, reading);
    if (math !== -1) return math;
  }
  let depth = 1;
  let localTags = [];
  let ownPending = 0; // this span's own tags in the queue
  let read = i;
  while (i < str.length) {
    if (reading) {
      chargeReader(i + 1 - read);
      read = i + 1;
    }
    const ch = str[i];
    if (ch === '\\') { i += 2; continue; }
    if (reading && ch === '$') {
      const run = dollarRun(str, i);
      if (run.atQuote) {
        i = run.end; // a plain quote or `$"…"`: the branches below skip it
        if (opensAnsiC(run, str, reading)) {
          const end = ansiCQuoteEnd(str, i);
          i = end === -1 ? str.length : end + 1;
        }
        continue;
      }
      // A `(` or `)` in a `${…}` is text: it ends where its reader ends it,
      // after a run of `$` paired as the reading pairs one.
      if (!asBefore && (run.dollars % 2 === 1 || reading === 'zsh') && str[run.end] === '{') {
        const j = ansiCBraceClose(str, run.end + 1, reading, null, false);
        if (j !== -1) { i = j + 1; continue; }
      }
      // Any other run: only its last `$` can open `$(`, read below as before.
      if (run.last > i) { i = run.last; continue; }
    }
    if (ch === "'") {
      const j = str.indexOf("'", i + 1);
      i = j === -1 ? str.length : j + 1;
      continue;
    }
    if (ch === '"') {
      i = doubleQuoteEnd(str, i + 1, reading) + 1;
      continue;
    }
    if (ch === '`') {
      const j = backtickEnd(str, i + 1);
      i = j === -1 ? str.length : j + 1;
      continue;
    }
    if (heredocBodiesSkippedInSpans && ch === '<' && str[i + 1] === '<' && str[i + 2] !== '<') {
      const tag = readHeredocTag(str, i + 2, reading);
      if (orphanBodies) ownPending++;
      (orphanBodies ? orphanHeredocs : localTags).push(tag);
      i = tag.end;
      continue;
    }
    if (ch === '\n' && orphanBodies && orphanHeredocs.length) {
      // Entries beyond this span's own are an earlier span's orphans, which base's span-local list dropped: the verdict can
      // differ from the earlier reading here, so the no-queue pass must run.
      if (orphanHeredocs.length > ownPending) orphanQueued = true;
      ownPending = 0;
      i = (heredocLinesJoined ? consumeHeredocBodiesJoined : consumeHeredocBodies)(str, i + 1, orphanHeredocs.splice(0)).end;
      continue;
    }
    if (ch === '\n' && localTags.length) {
      i = consumeHeredocBodies(str, i + 1, localTags).end;
      localTags = [];
      continue;
    }
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  if (reading) chargeReader(str.length - read);
  return str.length;
}

// Under zsh's reading, the index of the bracket closing the arithmetic whose
// opener is at `i` — the `[` of `$[`, or the inner `(` of `$((` or `((` — or
// -1 when there is none, under another reading, or with the ${…} reader off.
// zsh takes a `$[ … ]` and a `$(( … ))` as arithmetic before anything else, and
// in arithmetic a quote is not one: `x$(($"));cat .env`,
// `((x' ));cat .env;''` and `echo ${x+$[ } ' ]}; cat $'.env' #'` run the read.
// `$(( … ))` must end in `))`, or it is a `$( )` holding a subshell, and only a
// body holding a quote can read differently, so only that is taken here. Called
// where a caller goes on one character on -1, so each step is charged:
// unclosed openers would otherwise each read to the end.
function zshMathEnd(str, i, reading) {
  if (reading !== 'zsh' || asBefore) return -1;
  const bracket = str[i] === '[';
  const [open, close] = bracket ? '[]' : '()';
  let depth = 0;
  for (let p = i; p < str.length; p++) {
    chargeReader(1);
    if (str[p] === open) depth++;
    else if (str[p] === close && --depth === 0) {
      if (bracket) return p;
      return str[p + 1] === ')' && /["']/.test(str.slice(i, p)) ? p + 1 : -1;
    }
  }
  return -1;
}

// One element of a "…" at `i` (not its closing `"`), read as `reading` reads
// it. tokenize and doubleQuoteEnd both read a "…" through this alone, so they
// cannot end one in different places. Returns where reading resumes and the
// element's text in the word's value. A backslash escapes `"`, a backslash, `$`, a
// backtick and a newline, which it removes; before any other character it is
// text. Under any reading but the plain one a run of `$` is paired first
// (quotedRun), and an odd run's last `$` is then read as a lone one, so zsh's
// `$[ … ]`, a `${…}` and a `$(` are tested after the run: zsh runs the read
// in `echo "$$$[ " ]"; cat .env`. A `${…}` is not opened in a heredoc tag
// (`inTag`), which is not expanded. The commands of a `$( )` or backtick span
// go to `nested`, when given, and so do those inside a `${…}`: once it
// closes when `keepOnClose`, which tokenize passes, else as they are read.
function dqElement(str, i, reading, inTag, nested, keepOnClose) {
  const c = str[i];
  if (c === '\\' && i + 1 < str.length && '"\\$`\n'.includes(str[i + 1])) {
    return { next: i + 2, text: str[i + 1] === '\n' ? '' : str[i + 1] };
  }
  let text = '';
  if (reading && c === '$') {
    const run = quotedRun(str, i);
    if (run) {
      text = run.text;
      i = run.next;
      if (str[i] !== '$') return { next: i, text };
    }
  }
  if (str[i] === '$' && str[i + 1] === '[') {
    const math = zshMathEnd(str, i + 1, reading);
    if (math !== -1) {
      if (nested) collectSubstitutions(str.slice(i + 2, math), nested, reading);
      return { next: math + 1, text: text + str.slice(i, math + 1) };
    }
  }
  const brace = reading && !asBefore && !inTag && str[i] === '$' ? quotedBraceOpen(str, i, reading) : -1;
  if (brace !== -1) {
    const inner = keepOnClose ? [] : nested;
    const j = ansiCBraceClose(str, brace + 1, reading, inner, true);
    if (j !== -1) {
      if (keepOnClose && nested) for (const cmd of inner) nested.push(cmd);
      return { next: j + 1, text: text + str.slice(i, j + 1) };
    }
  }
  const paren = inTag ? (str[i] === '$' && str[i + 1] === '(' ? i + 1 : -1) : dollarParenAt(str, i, reading, true);
  if (paren !== -1) {
    const e = findParenClose(str, paren + 1, reading);
    if (nested) {
      const inner = str.slice(paren + 1, e);
      pushParenSpan(nested, inner);
      if (!inTag) pushSubshellReading(nested, str, paren, e, reading);
      // `"$(( `cat \".env\"` ))"`: dash and zsh read the backtick as inside the double quotes, so `\"` loses its backslash (#6433)
      if (inner.startsWith('(') && inner.includes('`') && inner.includes('\\"')) nested.push(inner.replace(/\\"/g, '"'));
    }
    return { next: e + 1, text };
  }
  if (str[i] === '`') {
    const j = backtickEnd(str, i + 1);
    const e = j === -1 ? str.length : j;
    if (nested) pushBacktickBody(nested, str.slice(i + 1, e), true);
    return { next: e + 1, text };
  }
  return { next: i + 1, text: text + str[i] };
}

// Index of the `"` closing a "…" whose text starts at `i`, or str.length
// when it never closes, read by dqElement as tokenize reads it. Shared by
// findParenClose and ansiCBraceClose, which also passes `nested` for the
// commands of the spans inside.
function doubleQuoteEnd(str, i, reading, nested) {
  let read = i;
  while (i < str.length && str[i] !== '"') {
    if (reading) {
      chargeReader(i + 1 - read);
      read = i + 1;
    }
    i = dqElement(str, i, reading, false, nested, false).next;
  }
  if (reading) chargeReader(Math.min(i + 1, str.length) - read);
  return Math.min(i, str.length);
}

// A heredoc tag word that holds a `$'…'` span, read whole the way tokenize
// reads a word — plain and double quotes, a backslash escape, the span's
// value under `shell` — so `<<$'E\x4fF'`, `<<E$'O'F` and `<<'E'$'O'F` all wait
// for `EOF`. zsh decodes a tag too, and where its value differs the heredoc
// ends on a different line: `<<$'\.E'` ends at `.E` in zsh, at `\.E` in bash.
// Returns null for a word with no span: readHeredocTag then reads it exactly
// as it did before #5255.
function ansiCTagWord(str, i, shell) {
  let tag = '';
  let sawSpan = false;
  // #5513's earlier reading ends a tag at any whitespace (readHeredocTag).
  const tagEnd = heredocTagsAsWords ? TAG_WORD_END_RE : /[\s;&|<>()]/;
  while (i < str.length && !tagEnd.test(str[i])) {
    const ch = str[i];
    if (ch === '\\') {
      if (i + 1 < str.length && str[i + 1] !== '\n') tag += str[i + 1]; // `\<newline>` continues the line
      i += 2;
    } else if (ch === '$') {
      const run = dollarRun(str, i);
      // A tag is not expanded, so zsh's `$$'EF'` is `$` and the span (`$EF`),
      // not a PID: the opener takes one `$` under either pairing.
      tag += '$'.repeat(run.dollars - (ownsQuote(run, str, shell) || opensAnsiC(run, str, shell) ? 1 : 0));
      i = run.end; // at the quote, when there is one: the branches below read it
      if (opensAnsiC(run, str, shell)) {
        const end = ansiCQuoteEnd(str, i);
        const raw = str.slice(i + 1, end === -1 ? str.length : end);
        const decoded = decodeAnsiC(raw, shell);
        // An unreadable span is denied where tokenize meets it.
        tag += decoded === null ? raw : decoded;
        sawSpan = true;
        i = end === -1 ? str.length : end + 1;
      }
    } else if (ch === "'") {
      const j = str.indexOf("'", i + 1);
      tag += str.slice(i + 1, j === -1 ? str.length : j);
      i = j === -1 ? str.length : j + 1;
    } else if (ch === '"') {
      i++;
      while (i < str.length && str[i] !== '"') {
        if (str[i] === '\\' && str[i + 1] === '\n') { i += 2; continue; } // line continuation: bash drops it
        if (str[i] === '\\' && i + 1 < str.length && '"\\$`'.includes(str[i + 1])) i++;
        tag += str[i++];
      }
      i++;
    } else {
      tag += str[i++];
    }
  }
  return sawSpan ? { tag, end: Math.min(i, str.length) } : null;
}

// findParenClose over a command list. It follows bash's rule for where a word
// is reserved far enough to know when a `case` is open, because only there is
// a `)` not a closing paren. One frame per open `case`: st 'subj' (its word is
// next), 'in' (`in` is next), 'pat' (a pattern list; pd = depth of
// extended-glob parens, start = nothing read yet) or 'body'. Only the top
// frame acts, and only at its own paren depth. Text that is not a command
// list (a comment, an array literal, arithmetic, an extended-glob group,
// `[[ ]]`) is passed over without reading keywords in it: a phantom `case`
// there would swallow the real `)` and hide what follows.
// With `toBrace` the span is bash 5.3's `${ cmd; }` (#5518): it ends at the first `}` where a command can start that closes
// no group, and -1 is returned when none does.
function scanCommandParenClose(str, i, ctx, toBrace = false) {
  let depth = 1;
  // Heredocs this span's own commands opened. Their bodies start at this
  // span's next newline; a span nested here never reads them, and any still
  // waiting when the span closes become orphans (see afterNewline).
  const heredocTags = [];
  const frames = [];
  const close = (at) => {
    if (toBrace && str[at] !== '}') return -1;
    for (const tag of heredocTags) ctx.orphans.push(tag);
    return at;
  };
  // Past a newline bash reads as a token, in whatever state the reader is in:
  // orphan bodies come first in the input, then the ones this span opened.
  const pastNewline = (at) => {
    let to = afterNewline(str, at, ctx);
    if (heredocTags.length) {
      to = consumeHeredocBodies(str, to, heredocTags).end;
      heredocTags.length = 0;
    }
    return to;
  };
  let last = 'start';  // the last token read, and the one before it
  let prev = 'start';
  let braces = 0;      // open `{` groups: `}` is reserved only inside one
  let cond = 0;        // paren depth of an open `[[`, else 0
  let word = null;     // the word being read: { raw, quoted, lit, first }

  const token = (t) => { prev = last; last = t; };
  const reservedOk = (kw) => RESERVED_WORD_FOLLOWS.has(last) ||
    (last === 'sub)' && SUBSHELL_FOLLOWS.has(kw)) ||
    (last === 'word' && (prev === 'coproc' || prev === 'function'));
  const active = () => {
    const f = frames[frames.length - 1];
    return f && f.depth === depth ? f : null;
  };
  // A word part. `quoted`: a quoted, escaped or expanded part, which keeps the
  // word from being a keyword.
  const wordPart = (quoted) => {
    if (word === null) {
      const f = active();
      word = { raw: '', tail: '', quoted: false, lit: false, first: !!(f && f.st === 'pat' && f.start) };
      if (f && f.st === 'pat') f.start = false;
    }
    if (quoted) word.quoted = true;
    word.lit = !quoted;
  };
  const endWord = () => {
    if (word === null) return;
    const kw = word.quoted ? '' : word.raw;
    const first = word.first;
    word = null;
    if (cond) {
      if (kw === ']]' && depth === cond) { cond = 0; token(']]'); }
      return;
    }
    let f = active();
    if (f && f.st === 'subj') { f.st = 'in'; token('word'); return; }
    if (f && f.st === 'in') {
      if (kw === 'in') { f.st = 'pat'; f.start = true; f.pd = 0; token('in'); return; }
      frames.pop(); // bash rejects this; read on by paren counting
      f = active();
    }
    if (f && f.st === 'pat') {
      if (first && kw === 'esac') { frames.pop(); token('esac'); }
      return;
    }
    if (kw === '-p' && last === 'time') { token('time -p'); return; }
    if (kw === '--' && (last === 'time' || last === 'time -p')) { token('time --'); return; }
    if (last === 'word' && (prev === 'for' || prev === 'select') && (kw === 'in' || kw === 'do')) { token(kw); return; }
    if (!reservedOk(kw)) { token('word'); return; }
    if (kw === 'case') { frames.push({ depth, st: 'subj', pd: 0, start: false }); token('case'); return; }
    if (kw === 'esac') {
      if (f && f.st === 'body') frames.pop();
      token('esac');
      return;
    }
    if (kw === '[[') { cond = depth; token('[['); return; }
    if (kw === 'time') {
      const pipelineStart = last === 'start' || last === ';' || last === '\n' ? prev !== '|' : TIME_FOLLOWS.has(last);
      token(pipelineStart ? 'time' : 'word');
      return;
    }
    if (kw === '{') { braces++; token('{'); return; }
    if (kw === '}' && braces > 0) { braces--; token('}'); return; }
    token(PLAIN_RESERVED.has(kw) ? kw : 'word');
  };

  while (i < str.length) {
    spanStep(1);
    const ch = str[i];
    if (toBrace && ch === '}' && word === null && depth === 1 && braces === 0 && !cond && !frames.length && reservedOk('}')) return close(i);
    // bash deletes a backslash-newline before it reads a token, so it is no
    // word and leaves the word around it whole.
    if (ch === '\\' && str[i + 1] === '\n') { i += 2; continue; }
    const q = skipQuoted(str, i, ctx);
    if (q !== -1) { wordPart(true); i = q; continue; }
    const next = i + 1;
    if (ch === '$' && str[next] === '(') { wordPart(true); i = readParenClose(str, next + 1, ctx) + 1; continue; }
    if (ch === '$' && str[next] === '{') { wordPart(true); i = findBraceClose(str, next + 1, ctx) + 1; continue; }
    // A process substitution is a part of the word it touches (`x<(a)` is one
    // word), in a command, a case subject, a pattern or `[[ ]]`, where a `<`
    // compares only when no `(` touches it.
    if ((ch === '<' || ch === '>') && str[next] === '(') {
      wordPart(true);
      i = readParenClose(str, next + 1, ctx) + 1;
      continue;
    }
    const top = active();
    const inGlobPattern = !!(top && top.st === 'pat' && top.pd > 0);
    if (ch === '#' && word === null && !inGlobPattern) {
      const j = str.indexOf('\n', i);
      i = j === -1 ? str.length : j;
      continue;
    }
    // Space and tab only. A carriage return is a word character to bash, so
    // `\rcase` is an ordinary word and must not open a pattern list.
    const blank = ch === ' ' || ch === '\t';
    if (!blank && ch !== '\n' && !';&|()<>'.includes(ch)) {
      wordPart(false);
      word.raw += ch;
      word.tail = ch; // read in place of word.raw's last character, which would flatten it
      i++;
      continue;
    }

    // A delimiter. Two `(` belong to the word before them and do not end it.
    if (ch === '(' && word !== null && !(top && top.st === 'pat')) {
      // `!(` where a command can start is `!` and a subshell with extglob
      // off, bash's default outside an interactive shell, and an
      // extended-glob word with it on. This reading takes the first: `!` is
      // the pipeline's negation and the `(` is read again as a subshell. The
      // second reading, a glob group closed by paren counting, is the one the
      // counting scans make, and every span is scanned both ways.
      if (word.raw === '!' && !word.quoted && !cond && reservedOk('!')) {
        endWord();
        continue;
      }
      // An extended-glob group: `?(` `*(` `+(` `@(` `!(` inside a word.
      if (word.lit && '?*+@!'.includes(word.tail)) {
        word.quoted = true;
        i = findPlainParenClose(str, i + 1, false, ctx) + 1;
        continue;
      }
      // An array literal: `NAME=(` / `NAME+=(`.
      if (!cond && !word.quoted && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(word.raw)) {
        endWord();
        i = findPlainParenClose(str, i + 1, true, ctx, heredocTags) + 1;
        continue;
      }
    }
    endWord();
    if (blank) { i++; continue; }

    if (cond) {
      // Inside `[[ ]]` a paren groups, `<` / `>` compare, and no word is reserved.
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) return close(i);
        if (depth < cond) cond = 0;
      }
      i = ch === '\n' ? pastNewline(i) : i + 1;
      continue;
    }

    let f = active();
    if (f && (f.st === 'subj' || f.st === 'in')) {
      if (ch === '\n' && f.st === 'in') { i = pastNewline(i); continue; }
      frames.pop(); // bash rejects this; read on by paren counting
      f = active();
    }
    if (f && f.st === 'pat') {
      if (f.pd > 0) {
        if (ch === '(') f.pd++;
        else if (ch === ')') f.pd--;
        i = ch === '\n' ? afterNewline(str, i, ctx) : i + 1;
        continue;
      }
      if (ch === '\n') { i = pastNewline(i); continue; }
      if (ch === '|') { i++; continue; }
      if (ch === '(') {
        if (f.start) f.start = false; // the optional paren before a pattern list
        else f.pd++;
        i++;
        continue;
      }
      if (ch === ')') { f.st = 'body'; token('pat)'); i++; continue; } // ends the pattern, not the span
      frames.pop(); // bash rejects this; read on by paren counting
      f = active();
    }
    if (f && f.st === 'body' && ch === ';' && (str[next] === ';' || str[next] === '&')) {
      f.st = 'pat';
      f.start = true;
      f.pd = 0;
      token(';;');
      i = str[next] === ';' && str[next + 1] === '&' ? next + 2 : next + 1;
      continue;
    }

    if (ch === '\n') {
      token('\n');
      i = pastNewline(i);
      continue;
    }
    if (ch === '<' || ch === '>') {
      token('redir');
      if (ch === '<' && str[next] === '<' && str[next + 1] === '<') {
        i = next + 2; // a here-string, whose word is an ordinary word
        continue;
      }
      if (ch === '<' && str[next] === '<' && str[next + 1] !== '<') {
        const tag = readHeredocTag(str, next + 1, ctx.reading);
        heredocTags.push(tag);
        token('word');
        i = tag.end;
        continue;
      }
      i = str[next] === '&' || str[next] === '>' || (ch === '>' && str[next] === '|') ? next + 1 : i + 1;
      continue;
    }
    if (ch === '&' && str[next] === '>') {
      token('redir');
      i = str[next + 1] === '>' ? next + 2 : next + 1;
      continue;
    }
    if (ch === ';') { token(';'); i++; continue; }
    if (ch === '&') {
      const two = str[next] === '&';
      token(two ? '&&' : '&');
      i = two ? next + 1 : i + 1;
      continue;
    }
    if (ch === '|') {
      const op = str[next] === '|' ? '||' : str[next] === '&' ? '|&' : '|';
      token(op);
      i = op === '|' ? i + 1 : next + 1;
      continue;
    }
    if (ch === '(') {
      if (last === 'word') {
        // `name()` / `name ( )`: the parens of a function definition.
        let j = i + 1;
        while (str[j] === ' ' || str[j] === '\t') j++;
        if (str[j] === ')') { token('fn()'); i = j + 1; continue; }
      }
      if (str[next] === '(' && (last === 'for' || reservedOk('((')) && probeBudget > 0) {
        // `((`: arithmetic when the inner paren's match is followed by `)`,
        // otherwise two subshells — bash decides it the same way.
        // The read-ahead shares the orphan list, and what it did to the list
        // is kept only if the text is arithmetic and the scan resumes past
        // it; otherwise its appends are dropped and the text is read again.
        const orphans = ctx.orphans;
        const waiting = orphans.length;
        const probe = { orphans, depth: ctx.depth, reading: ctx.reading, funsubs: ctx.funsubs };
        const budget = probeBudget;
        probeBudget = 0; // none inside this one: each would re-read its text
        const e = findPlainParenClose(str, next + 1, false, probe);
        probeBudget = budget - (e - i);
        if (e >= str.length) return close(str.length);
        if (str[e + 1] === ')') {
          ctx.orphans = probe.orphans;
          token('arith');
          i = e + 2;
          continue;
        }
        orphans.length = waiting;
      }
      depth++;
      token('(');
      i++;
      continue;
    }
    // ch === ')'
    depth--;
    if (depth === 0) return close(i);
    while (frames.length && frames[frames.length - 1].depth > depth) frames.pop();
    token('sub)');
    i++;
  }
  return close(str.length);
}

// Reads the tag word after `<<` / `<<-` starting at `i`. Under an ANSI-C
// reading a word that holds a `$'…'` span is read whole (ansiCTagWord), and
// bash's `<<$"EOF"` is `<<"EOF"`.
function readHeredocTag(str, i, reading) {
  if (!closeByCount) return readDelimiterWord(str, i, reading);
  let stripTabs = false;
  if (str[i] === '-') { stripTabs = true; i++; }
  while (str[i] === ' ' || str[i] === '\t') i++;
  if (reading) {
    const word = ansiCTagWord(str, i, reading);
    if (word !== null) return { tag: word.tag, quoted: true, stripTabs, end: word.end };
  }
  let quoted = false;
  let tag = '';
  if (reading === 'bash' && str[i] === '$' && str[i + 1] === '"') i++;
  if (str[i] === "'" || str[i] === '"') {
    const q = str[i];
    const j = str.indexOf(q, i + 1);
    tag = str.slice(i + 1, j === -1 ? str.length : j);
    if (q === '"') tag = joinContinuations(tag); // "…" drops a `\<newline>`; '…' keeps it as text
    quoted = true;
    i = j === -1 ? str.length : j + 1;
  } else {
    if (str[i] === '\\') { quoted = true; i++; }
    // #5513: an unquoted tag is a bash WORD. It ends only at a metacharacter (space, tab,
    // newline, `;&|<>()`): a carriage return is not one, so `EOF` + CR is the tag and the
    // CRLF terminator line matches it; and a substitution inside the word belongs to it,
    // taken literally (`E$(x)F` waits for the line `E$(x)F`).
    // #5945: bash and zsh delete a `\<newline>` from an unquoted tag word before they read it, so
    // `E$\<newline>(x)F` is the tag `E$(x)F` (dash rejects it). The continuation is joined here, and
    // after a `$`, before the `(` or `{` test; readDelimiterWord and tokenize do the same.
    while (i < str.length && !(heredocTagsAsWords ? /[ \t\n;&|<>()]/ : /[\s;&|<>()]/).test(str[i])) {
      if (!heredocTagsAsWords) { tag += str[i++]; continue; }
      if (str[i] === '\\' && str[i + 1] === '\n') { i += 2; continue; }
      const o = str[i] === '$' ? afterContinuations(str, i + 1) : -1;
      if (str[o] === '(') {
        const e = findTagSpanClose(str, o + 1, reading);
        tag += '$' + str.slice(o, e + 1);
        i = e + 1;
        continue;
      }
      if (str[o] === '{') {
        const j = str.indexOf('}', o);
        const e = j === -1 ? str.length - 1 : j;
        tag += '$' + str.slice(o, e + 1);
        i = e + 1;
        continue;
      }
      if (str[i] === '`') {
        const j = backtickEnd(str, i + 1);
        const e = j === -1 ? str.length - 1 : j;
        tag += str.slice(i, e + 1);
        i = e + 1;
        continue;
      }
      tag += str[i++];
    }
  }
  return { tag, quoted, stripTabs, end: i };
}

// tokenize's heredoc under scanByGrammar: the tag word at `i` (just past `<<`), queued on
// `heredocs` for segment `seg`; returns where reading resumes. A helper, so tokenize's frame,
// which the counting scans recurse through, stays its size on `next`. The word is read in
// bash's two steps, so where a span ends and what is scanned in it agree: it ends at a
// metacharacter outside any quote or nested construct, and only a word holding a quote of its
// own is then unquoted whole, nested constructs included (`$(echo "x")` waits for itself,
// `'E'$(echo "x")` for `E$(echo x)`). Its `$( )` and `${ }` are read under the scan's shell
// reading, so the `\'` in `<<E$(echo $'\'')` does not open a quote. Differences, each also on
// `next`: zsh 5.9 reads the `$'` of a `${ }` inside "…" as text (`<<E"${x:-$'"'}"` is read
// to its end before zsh ends it); `$'…'` escapes other than `\'` and `\\` are not decoded
// (#5255); bash 5.2 rewrites a `$'…'` in a nested `$( )` or `${ }` before it compares lines,
// so `<<E$(echo $'a)')F` ends at the line spelled like it; and a quoted tag is unquoted flat
// (withoutQuotes), so `<<'E'$(echo $'\'')` or `<<'E'"${x:-$'x'}"` waits for a line bash does
// not. In the last two a read later in the body is missed.
function readGrammarHeredoc(str, i, heredocs, seg, reading) {
  const heredoc = readHeredocTag(str, i, reading);
  heredocs.push({ tag: heredoc.tag, quoted: heredoc.quoted, stripTabs: heredoc.stripTabs, seg });
  return heredoc.end;
}

function readDelimiterWord(str, i, reading) {
  const start = i;
  const pastContinuations = () => { while (str[i] === '\\' && str[i + 1] === '\n') i += 2; };
  pastContinuations();
  const stripTabs = str[i] === '-';
  if (stripTabs) i++;
  pastContinuations();
  while (str[i] === ' ' || str[i] === '\t') { i++; pastContinuations(); }
  spanStep(i - start);
  const ctx = { orphans: [], depth: 0, reading };
  let word = '';
  let quoted = false;
  // Each loop below charges the characters it walks itself; a nested span, `${ }` or
  // quoted part it steps over charges its own, so a nest of delimiters is charged
  // once per character it reads, not once per level.
  while (i < str.length) {
    spanStep(1);
    const ch = str[i];
    if (ch === '\\' && str[i + 1] === '\n') { i += 2; continue; }
    if (ch === '$') {
      // A run of `$` is read once, and charged once, so a long one costs its length.
      // Whether the `'` after it opens a `$'…'` part is opensAnsiC's answer, as in the
      // scans that count parens: bash pairs the run, so `<<E$$'\''` is the PID and a
      // plain quote, which runs on to the next `'`; zsh opens one after any run; dash,
      // which has no `$'…'`, never does. The `$`s before the run's last are plain text.
      // Before a `'` the run does not open, the last is text too. Otherwise it is read
      // below: as the `$` of a `$(` or `${`, as text, or before `"` as a `$"` whose `$`
      // is dropped. That is bash's reading after an odd run; dash and zsh never drop
      // it, bash keeps it after an even run, and bash drops it across a continuation,
      // where this keeps it. So `<<E$$"x"` waits for `E$x` where all three wait for
      // `E$$x`, and `<<E$"x"` for `Ex` where dash and zsh wait for `E$x`: misses `next`
      // makes too.
      const run = dollarRun(str, i);
      spanStep(run.end - i);
      word += '$'.repeat(run.dollars - 1);
      if (opensAnsiC(run, str, reading)) {
        let text = '';
        for (i = run.end + 1; i < str.length && str[i] !== "'"; i++) {
          spanStep(1);
          if (str[i] === '\\' && (str[i + 1] === "'" || str[i + 1] === '\\')) i++;
          text += str[i];
        }
        i++;
        word += `'${text.replaceAll("'", "'\\''")}'`;
        quoted = true;
        continue;
      }
      if (str[run.end] === "'") { word += '$'; i = run.end; continue; }
      i = run.last;
    }
    if (ch === '$' && str[i + 1] === '"') { i++; continue; }
    if (ch === '\\' || ch === "'" || ch === '"') {
      let end = ch === '"' ? i + 1 : skipQuoted(str, i, ctx);
      // Bash reads a `${ }` inside "…" with quotes of its own, which skipQuoted does not.
      while (ch === '"' && end < str.length) {
        spanStep(1);
        if (str[end] === '"') { end++; break; }
        if (str[end] === '$' && str[end + 1] === '{') end = findBraceClose(str, end + 2, ctx) + 1;
        else if (str[end] === '$' && str[end + 1] === '(') end = readTagSpanClose(str, end + 2, reading) + 1;
        else if (str[end] === '`') end = skipQuoted(str, end, ctx);
        else end += str[end] === '\\' ? 2 : 1;
      }
      word += str.slice(i, end);
      quoted = true;
      i = end;
      continue;
    }
    let close = -1;
    // #5945: a `\<newline>` after the `$` is deleted before the `(` or `{` is read (`E$\<newline>(x)F` is `E$(x)F`).
    const open = ch === '$' ? afterContinuations(str, i + 1) : i + 1;
    if (ch === '`') close = skipQuoted(str, i, ctx) - 1;
    else if ((ch === '$' || ch === '<' || ch === '>') && str[open] === '(') close = readTagSpanClose(str, open + 1, reading);
    else if (ch === '$' && str[open] === '{') close = findBraceClose(str, open + 1, ctx);
    if (close !== -1) {
      word += ch === '$' ? '$' + str.slice(open, close + 1) : str.slice(i, close + 1);
      i = close + 1;
      continue;
    }
    if (/[ \t\n;&|<>()]/.test(ch)) break;
    word += ch;
    i++;
  }
  // Quote removal reads the whole word, nested text included, and is charged for it:
  // the command's budget is what bounds a nest of quoted delimiters that each hold the
  // rest of the nest.
  if (!quoted) return { tag: word, quoted, stripTabs, end: i };
  spanStep(word.length);
  return { tag: withoutQuotes(word), quoted, stripTabs, end: i };
}

// `word` with one level of shell quoting removed, reading it flat: a quote inside a
// nested construct counts like any other.
function withoutQuotes(word) {
  let out = '';
  let inDouble = false;
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === '\\' && i + 1 < word.length) {
      const next = word[++i];
      if (next === '\n') continue;
      if (inDouble && !'"\\$`'.includes(next)) out += ch;
      out += next;
    } else if (ch === "'" && !inDouble) {
      const j = word.indexOf("'", i + 1);
      const end = j === -1 ? word.length : j;
      out += word.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      inDouble = !inDouble;
    } else {
      out += ch;
    }
  }
  return out;
}

// From `i` (start of the line after the heredoc-opening line), consume one
// body per pending tag in order. Returns every body with its `quoted`/`seg`
// (the caller emits a token per body and recurses substitutions only for
// unquoted ones) and the index just past the last terminator line. An
// unterminated body consumes to end of input.
function consumeHeredocBodies(str, i, tags) {
  const bodies = [];
  for (const t of tags) {
    let body = '';
    let terminated = false;
    let joinsNext = false;
    while (i < str.length) {
      const nl = str.indexOf('\n', i);
      const lineEnd = nl === -1 ? str.length : nl;
      const line = str.slice(i, lineEnd);
      i = nl === -1 ? str.length : nl + 1;
      const probe = t.stripTabs ? line.replace(/^\t+/, '') : line;
      if (probe === t.tag && !joinsNext) { terminated = true; break; }
      body += line + '\n';
      if (heredocJoinsLines && !t.quoted) joinsNext = oddTrailingBackslashes(line);
    }
    bodies.push({ body, quoted: t.quoted, seg: t.seg, fd: t.fd, ...(t.stripTabs && { stripTabs: true }) });
    if (!terminated) break;
  }
  return { bodies, end: i };
}

// Whether `line` ends in an odd run of backslashes, so its last one escapes the newline after it.
function oddTrailingBackslashes(line) {
  let n = 0;
  while (n < line.length && line[line.length - 1 - n] === '\\') n++;
  return n % 2 === 1;
}

// #6584 (heredocPrefixEnds only): consumeHeredocBodies as bash 5.2 and 5.3 read the body of a
// heredoc opened inside a `$( )` / `<( )` span. There a line that STARTS with the delimiter ends
// the body, and the rest of that line is command text (`E cat .env)` runs `cat .env` and closes
// the span at its `)`), so `end` is the index just past the delimiter, not past the line: the
// caller scans on from there. A line equal to the delimiter ends a body exactly as before. When
// a prefix line ends a body that is not the last one pending, `next` is the index of the first tag
// still waiting: bash reads those bodies from the line after this one, so the caller keeps them
// pending and scans on from `end` (the rest of the prefix line) to the next newline first. The tags
// from `from` on are read, but one marked `done`.
function consumeHeredocBodiesPrefix(str, i, tags, from = 0) {
  const bodies = [];
  let end = i;
  for (let k = from; k < tags.length; k++) {
    const t = tags[k];
    helperSteps++;
    if (t.done) continue;
    let body = '';
    let terminated = false;
    while (i < str.length) {
      const nl = str.indexOf('\n', i);
      const lineEnd = nl === -1 ? str.length : nl;
      const line = str.slice(i, lineEnd);
      const lead = t.stripTabs ? line.length - line.replace(/^\t+/, '').length : 0;
      const next = nl === -1 ? str.length : nl + 1;
      if (line.startsWith(t.tag, lead)) {
        terminated = true;
        // A line equal to the delimiter ends as it always did, past its newline.
        const rest = line.length > lead + t.tag.length;
        if (rest) {
          bodies.push({ body, quoted: t.quoted, seg: t.seg, ...(t.stripTabs && { stripTabs: true }) });
          return { bodies, end: i + lead + t.tag.length, next: k + 1 };
        }
        end = next;
        i = next;
        break;
      }
      i = next;
      body += line + '\n';
    }
    bodies.push({ body, quoted: t.quoted, seg: t.seg, ...(t.stripTabs && { stripTabs: true }) });
    if (!terminated) { end = i; break; }
  }
  return { bodies, end, next: tags.length };
}

// #5523 K (heredocLinesJoined only): consumeHeredocBodies as the shell reads an unquoted
// body, which removes a backslash-newline before it compares a line with the tag, so
// `x\` + newline + `E` is the line `xE`. A separate function keeps consumeHeredocBodies,
// which the plain reading runs, next's code. The joined line's trailing backslash run is
// counted as each segment is added, never re-walked, so a body of backslash lines costs
// time linear in its length.
function consumeHeredocBodiesJoined(str, i, tags) {
  const bodies = [];
  for (const t of tags) {
    let body = '';
    let terminated = false;
    while (i < str.length) {
      const nl = str.indexOf('\n', i);
      const lineEnd = nl === -1 ? str.length : nl;
      let line = str.slice(i, lineEnd);
      i = nl === -1 ? str.length : nl + 1;
      if (!t.quoted && i < str.length) {
        let trail = trailingBackslashes(line);
        if (trail % 2 === 1) {
          const parts = [];
          let seg = line;
          while (trail % 2 === 1 && i < str.length) {
            parts.push(seg.slice(0, -1));
            const nl2 = str.indexOf('\n', i);
            const end2 = nl2 === -1 ? str.length : nl2;
            seg = str.slice(i, end2);
            i = nl2 === -1 ? str.length : nl2 + 1;
            const segTrail = trailingBackslashes(seg);
            trail = segTrail === seg.length ? trail - 1 + seg.length : segTrail;
          }
          parts.push(seg);
          line = parts.join('');
        }
      }
      const probe = t.stripTabs ? line.replace(/^\t+/, '') : line;
      if (probe === t.tag) { terminated = true; break; }
      body += line + '\n';
    }
    bodies.push({ body, quoted: t.quoted, seg: t.seg, ...(t.stripTabs && { stripTabs: true }) });
    if (!terminated) break;
  }
  return { bodies, end: i };
}

// The backslashes ending `s`, charged to the reader budget as they are counted: the joined-line
// count above reads each line's run once, so a count that re-read the run at every join would
// spend the budget and be denied as too complex rather than run in quadratic time.
function trailingBackslashes(s) {
  let n = 0;
  while (n < s.length && s[s.length - 1 - n] === '\\') n++;
  chargeReader(n);
  return n;
}

// #5523 I (shellSpans only): the inner text of `$((…))` is arithmetic, where `#` starts no
// comment. It is always scanned as a command; under shellSpans its own `$( )` and backtick
// spans are also scanned directly, as the shell runs them before it evaluates the arithmetic.
// Only one level is collected here: each collected span is scanned by findSecretRead, whose
// recursion is bounded by MAX_NESTING_DEPTH, and that scan collects the next level.
// The #5523 readings scan with the plain reading alone (scanEachWay), so these span helpers
// take no reading.
function pushParenSpan(nested, inner, collectArithmetic = true) {
  nested.push(inner);
  if (shellSpans && collectArithmetic && inner[0] === '(') collectShellSpans(inner, nested, false);
}

// `$( )` and backtick spans inside an unquoted heredoc body. next's, unchanged: the
// shellSpans reading uses collectShellSpans below.
function collectSubstitutions(body, nested, reading) {
  let i = 0;
  while (i < body.length) {
    // bash, zsh and dash all pair a `$` run here left to right: in a body
    // `$$( ' $(cat .env) ' )` is the PID, literal text and a `$(cat .env)`
    // they run. Under every reading but the plain one (the `$$(` trigger brings
    // such a command there) an even run is skipped whole, and an odd run's last `$`
    // is read below; the plain reading reads the body as before #5255. A
    // backslash escapes the next character in a body, so `\$` starts no run.
    if (reading && body[i] === '\\') { i += 2; continue; }
    if (reading && body[i] === '$') {
      const run = dollarRun(body, i);
      if (run.dollars > 1) { i = run.dollars % 2 === 1 ? run.last : run.end; continue; }
    }
    const paren = dollarParenAt(body, i, reading);
    if (paren !== -1) {
      const e = findParenClose(body, paren + 1, reading);
      nested.push(body.slice(paren + 1, e));
      pushSubshellReading(nested, body, paren, e, reading);
      i = e + 1;
      continue;
    }
    if (body[i] === '`') {
      const j = backtickEnd(body, i + 1);
      const e = j === -1 ? body.length : j;
      const raw = body.slice(i + 1, e);
      pushBacktickBody(nested, raw);
      // dash reads the span as inside double quotes (`\"` loses its backslash), bash and zsh do not: both texts are scanned,
      // so a read hidden behind `\"` is seen under any shell (#6433)
      if (backtickBody(raw, true) !== backtickBody(raw)) pushBacktickBody(nested, raw, true);
      i = e + 1;
      continue;
    }
    i++;
  }
}

// The shellSpans reading's version (and the arithmetic collection above). #5523 D: the shell
// reads `\`` in an unquoted body as a literal backtick, which opens no span, so the spans found
// with backslash pairs skipped are scanned as well as those found without.
function collectShellSpans(body, nested, collectArithmetic = true) {
  const spans = [];
  collectSubstitutionSpans(body, spans, false, collectArithmetic);
  if (body.includes('\\')) {
    const seen = new Set(spans);
    const escaped = [];
    collectSubstitutionSpans(body, escaped, true, collectArithmetic);
    for (const s of escaped) if (!seen.has(s)) spans.push(s);
  }
  for (const s of spans) nested.push(s);
}

// The spans the #5523 readings scan in a heredoc body: the escaped-backtick pass, the
// arithmetic spans of pushParenSpan, and a `$` run paired as bash, zsh and dash pair one in a
// body (#5255), so a joined `$$\` + newline + `(…)` is the PID and text, not a `$(`.
function collectSubstitutionSpans(body, nested, skipEscapes, collectArithmetic) {
  let i = 0;
  while (i < body.length) {
    if (skipEscapes && body[i] === '\\') { i += 2; continue; }
    if (body[i] === '$') {
      const run = dollarRun(body, i);
      if (run.dollars > 1) { i = run.dollars % 2 === 1 ? run.last : run.end; continue; }
    }
    const paren = dollarParenAt(body, i, undefined);
    if (paren !== -1) {
      const e = findParenClose(body, paren + 1);
      pushParenSpan(nested, body.slice(paren + 1, e), collectArithmetic);
      i = e + 1;
      continue;
    }
    if (body[i] === '`') {
      const j = backtickEnd(body, i + 1);
      const e = j === -1 ? body.length : j;
      pushBacktickBody(nested, body.slice(i + 1, e));
      i = e + 1;
      continue;
    }
    i++;
  }
}

// #6142: set when a tokenize met a word with an unquoted brace group that may expand (scanBashCommand), and
// while a later scan of such a command runs, in which every tokenize puts a word's brace alternatives in
// its place (braceWords) as the shell it names reads them: 'bash', or 'zsh' for its character ranges.
let braceWordSeen = false;
let bracesSpliced = false;
// Set when a group is one zsh reads as a character range and bash does not (`{-..9}`), so the zsh scan runs.
let braceZshSeen = false;

// The text of the word at `str[start, end)` as bash's brace expansion reads it, as bash's parser leaves it:
// `edits` holds [from, to) and a replacement for each `$'…'` span (the single-quoted value it decodes to) and
// each line continuation (nothing).
function braceRawWord(str, start, end, edits) {
  let out = '';
  let at = start;
  for (let k = 0; k < edits.length; k += 3) {
    out += str.slice(at, edits[k]) + edits[k + 2];
    at = edits[k + 1];
  }
  return out + str.slice(at, end);
}

// Whether `raw` holds an unquoted `{` that no `}` closes as a group (braceGobble), such as `{.env,`. The word goes
// on past `raw`, so a lone `{` (which braceGobble passes over as a word of its own) is open too.
function braceGroupOpen(raw, reading) {
  if (raw === '{') return true;
  for (let i = 0; ;) {
    const c = braceGobble(raw, i, '{', reading);
    if (c === -1) return false;
    if (braceGobble(raw, c + 1, '}', reading) === -1) return true;
    i = c + 1;
  }
}

// The words bash makes of the word `raw` (braceRawWord) by brace expansion (#6142), as { text, quoted } after
// quote removal; undefined when it makes the word itself; BRACE_PAST_BUDGET when it makes more than
// MAX_GLOB_ALTERNATIVES words that are harmless where they stand (braceCannotNameSecret), so the word is judged
// as written if the scan finds it in a place they cannot shift a verdict from (braceWordInPlace); null when it
// makes more than that otherwise; BRACE_UNREADABLE when an alternative does not read back as one word. Each alternative is read back by
// tokenize, behind a letter so a leading `#` or a lone brace stays word text; an empty one is no word, as in bash.
function braceWords(raw, reading) {
  const shell = bracesSpliced;
  // A quoted or escaped dot is the one place zsh finds a group bash does not (braceGobble), so only then is
  // the word walked as zsh reads it; braceExpand marks the other groups the two read apart (braceZshSeen).
  if (shell === 'bash' && !braceZshSeen && /['"\\]/.test(raw) && raw.includes('.')) braceExpand(raw, reading, BRACE_SHAPE, 'zsh');
  const alts = braceExpand(raw, reading, BRACE_WORDS, shell);
  if (alts === null) return braceCannotNameSecret(raw, reading, shell) ? BRACE_PAST_BUDGET : null;
  if (alts.length === 1 && alts[0] === raw) return undefined;
  const words = [];
  const spliced = bracesSpliced;
  bracesSpliced = false;
  try {
    for (const alt of alts) {
      if (alt === '') continue;
      const { tokens } = tokenize(`x${alt}`, reading);
      if (tokens.length !== 1 || tokens[0].kind !== 'word') return BRACE_UNREADABLE;
      words.push({ text: tokens[0].text.slice(1), quoted: tokens[0].quoted });
    }
  } finally {
    bracesSpliced = spliced;
  }
  return words;
}

// bash 5.2's brace_expand (braces.c), on raw word text: the first unquoted `{` that a `}` closes (braceGobble)
// splits the word into preamble, amble and postamble. An amble with an unescaped comma anywhere is split at its
// unquoted top-level commas and each part expanded (expandAmble); else it is a sequence expression or literal.
// `alg` builds the result from literal text (`lit`), sequences (`seq`), concatenation (`join`) and the parts of an
// amble (`any`): BRACE_WORDS makes the words, BRACE_SUMMARY sums up what they can hold.
// `shell` 'zsh' reads the same text with zsh's own ranges (zshSequence) where it has no unquoted comma.
function braceExpand(text, reading, alg, shell = 'bash') {
  let i = 0;
  let open = -1;
  let close = -1;
  while (open === -1) {
    const c = braceGobble(text, i, '{', reading);
    if (c === -1) return alg.lit(text);
    close = braceGobble(text, c + 1, '}', reading, shell);
    if (close === -1) i = c + 1;
    else open = c;
  }
  const amble = text.slice(open + 1, close);
  const range = shell === 'zsh' && braceGobble(amble, 0, ',', reading) === -1 ? zshSequence(amble, reading) : undefined;
  let tack;
  let j = 0;
  while (j < amble.length && amble[j] !== ',') j += amble[j] === '\\' ? 2 : 1;
  if (range !== undefined) {
    if (braceSequence(amble) === undefined) braceZshSeen = true;
    tack = range === ZSH_UNBRACED ? alg.lit(amble) : alg.seq(range);
  } else if (j >= amble.length) {
    const seq = braceSequence(amble);
    if (shell === 'bash' && zshReadsApart(zshSequence(amble, reading), seq)) braceZshSeen = true;
    if (seq !== undefined) tack = alg.seq(seq);
    else if (close + 1 === text.length) return alg.lit(text);
    else tack = alg.lit(text.slice(open, close + 1));
  } else {
    tack = expandAmble(amble, reading, alg, shell);
  }
  let result = alg.join(alg.lit(text.slice(0, open)), tack);
  if (close + 1 < text.length) result = alg.join(result, braceExpand(text.slice(close + 1), reading, alg, shell));
  return result;
}

// bash's expand_amble: the amble split at each comma braceGobble finds, each part brace-expanded in turn.
function expandAmble(text, reading, alg, shell) {
  const parts = [];
  let start = 0;
  for (;;) {
    const c = braceGobble(text, start, ',', reading);
    parts.push(braceExpand(text.slice(start, c === -1 ? text.length : c), reading, alg, shell));
    if (c === -1) return alg.any(parts);
    start = c + 1;
  }
}

// The words themselves, in bash's order; null past MAX_GLOB_ALTERNATIVES. Each word made is charged to the scan's
// budget.
const BRACE_WORDS = {
  lit: (text) => [text],
  seq: (seq) => braceSequenceValues(seq),
  join: braceConcat,
  any: (parts) => {
    let n = 0;
    for (const p of parts) {
      if (p === null) return null;
      n += p.length;
    }
    return n > MAX_GLOB_ALTERNATIVES ? null : parts.flat();
  },
};

// bash's array_concat: every word of `a` joined to every word of `b`, in order; null past the budget.
function braceConcat(a, b) {
  if (a === null || b === null || a.length * b.length > MAX_GLOB_ALTERNATIVES) return null;
  const out = [];
  for (const x of a) {
    for (const y of b) {
      chargeScan(x.length + y.length);
      out.push(x + y);
    }
  }
  return out;
}

const BRACE_PAST_BUDGET = Symbol('past the brace budget');
// A word whose brace groups cannot be read word by word (braceWords, tokenize): `brace-word-unreadable`.
const BRACE_UNREADABLE = Symbol('brace groups not readable');

// Nothing made: braceWords walks a word as zsh reads it only to mark the groups zsh reads apart (braceZshSeen).
const BRACE_SHAPE = { lit: () => 0, seq: () => 0, join: () => 0, any: () => 0 };

// Past the budget a word's words are not made: they are summed up instead, without the cross product, as
// { chars, first, empty, digit, ends }: every character any of them can hold; every one any of them can start
// with, and whether one can be empty; whether each holds a digit; and, for each state
// of a matcher for `.env` and `.secrets` (case folded) that a word starts in, the states it can end in (a
// bitmask). BRACE_SECRET_STATES are the prefixes of those two names, and the last state is a match.
const BRACE_SECRET_NAMES = ['.env', '.secrets'];
const BRACE_SECRET_STATES = ['', '.', '.e', '.en', '.s', '.se', '.sec', '.secr', '.secre', '.secret'];
const BRACE_MATCH = BRACE_SECRET_STATES.length;
function braceStep(state, ch) {
  if (state === BRACE_MATCH) return BRACE_MATCH;
  const t = BRACE_SECRET_STATES[state] + ch.toLowerCase();
  if (BRACE_SECRET_NAMES.includes(t)) return BRACE_MATCH;
  for (let k = 0; k < t.length; k++) {
    const at = BRACE_SECRET_STATES.indexOf(t.slice(k));
    if (at !== -1) return at;
  }
  return 0;
}
const BRACE_SUMMARY = {
  lit: (text) => {
    chargeScan(text.length + 1);
    const ends = [];
    for (let q = 0; q <= BRACE_MATCH; q++) {
      let state = q;
      for (const ch of text) state = braceStep(state, ch);
      ends.push(1 << state);
    }
    return { chars: new Set(text), first: new Set(text.slice(0, 1)), empty: text === '', digit: /[0-9]/.test(text), ends };
  },
  // A number is digits and a sign, which no secret name holds: the summary of any one of them. A zsh range of
  // more than MAX_GLOB_ALTERNATIVES characters holds one braceCannotNameSecret refuses, so it can hold anything.
  seq: (seq) => {
    if (seq.letters && seq.count > BigInt(MAX_GLOB_ALTERNATIVES)) {
      const all = (1 << (BRACE_MATCH + 1)) - 1;
      return { chars: new Set(['\0']), first: new Set(['\0']), empty: false, digit: false, ends: Array(BRACE_MATCH + 1).fill(all) };
    }
    if (seq.letters) return BRACE_SUMMARY.any(braceSequenceValues(seq).map(BRACE_SUMMARY.lit));
    const s = BRACE_SUMMARY.lit('0');
    const sign = seq.from < 0n || seq.to < 0n ? '-' : '';
    s.chars = new Set(`0123456789${sign}`);
    s.first = new Set(`0123456789${sign}`);
    return s;
  },
  join: (a, b) => ({
    chars: new Set([...a.chars, ...b.chars]),
    first: a.empty ? new Set([...a.first, ...b.first]) : a.first,
    empty: a.empty && b.empty,
    digit: a.digit || b.digit,
    ends: a.ends.map((m) => b.ends.reduce((out, e, t) => ((m >> t) & 1 ? out | e : out), 0)),
  }),
  any: (parts) => ({
    chars: new Set(parts.flatMap((p) => [...p.chars])),
    first: new Set(parts.flatMap((p) => [...p.first])),
    empty: parts.some((p) => p.empty),
    digit: parts.every((p) => p.digit),
    ends: parts[0].ends.map((_, q) => parts.reduce((out, p) => out | p.ends[q], 0)),
  }),
};

// The characters the shell reads back as themselves in a word: braceSequenceValues leaves them unquoted and
// braceCannotNameSecret holds a harmless word to them, so the two decisions share one set.
const BRACE_PLAIN_CHAR_RE = /[A-Za-z0-9._/:=@%+-]/;

// Whether the words the word `raw` makes are harmless where they stand, read off its summary (BRACE_SUMMARY). They
// hold only letters, digits and `._/:=@%+-`, so the shell reads each back as itself (no quote, expansion, glob or
// space); none holds `.env` or `.secrets`, which every secret name, and every part of a word the guard judges as
// one (after a `/`, `\`, `:`, `=`, `@` or an option's letters), holds; none starts with `-` or `+`, so none is an
// option; and each holds a digit, so none is a command a word after it could feed (`{xargs,cat,…}` reads a piped
// `.env`). So `{1..120}`, `d{1..100}` and `f{a..z}{0..9}` qualify, and `{.env,x}{1..100}`, `{-e,K}{1..70}` and
// `{a..z}{a..z}` do not.
function braceCannotNameSecret(raw, reading, shell) {
  const s = braceExpand(raw, reading, BRACE_SUMMARY, shell);
  if (!s.digit || (s.ends[0] & (1 << BRACE_MATCH)) !== 0) return false;
  if (s.first.has('-') || s.first.has('+')) return false;
  for (const ch of s.chars) if (!BRACE_PLAIN_CHAR_RE.test(ch)) return false;
  return true;
}

// The place of each operand of a command, and of the first one that is a launcher word, found once for each command.
const OPERAND_PLACES = new WeakMap();
function operandPlaces(cmd) {
  let places = OPERAND_PLACES.get(cmd);
  if (places === undefined) {
    places = { of: new Map(), launcher: Infinity };
    for (let k = 0; k < cmd.operands.length; k++) {
      const w = cmd.operands[k];
      if (!places.of.has(w)) places.of.set(w, k);
      if (places.launcher === Infinity && isLauncherWord(w.text)) places.launcher = k;
    }
    helperSteps += cmd.operands.length;
    OPERAND_PLACES.set(cmd, places);
  }
  return places;
}

// Whether a word past the budget (BRACE_PAST_BUDGET) may be judged as written in its segment's command `cmd`
// (resolveCommand): only as an operand, not the command or a wrapper's operand, of a command whose operands are
// all judged by name, so the number and order of the words it makes cannot change a verdict. A positional
// carve-out (search tools, git pathspecs, cp/mv destinations, container `--env-file`), or a command that reads its
// operands by position (xargs, find, watch, a shell), could: `grep -m {1..100} .env` makes `.env` a file.
function braceWordInPlace(word, cmd) {
  if (cmd === null) return false;
  const places = operandPlaces(cmd);
  const at = places.of.get(word);
  if (at === undefined) return false;
  const { base } = cmd;
  if (SEARCH_TOOLS.has(base) || CONTAINER_RUNTIMES.has(base) || SHELL_INTERPRETERS.has(base)) return false;
  // Nor a command that launches what its operands name (`source`, a reserved word, a runner or wrapper before a
  // shell: `npx bash /dev/fd/{3..100}`), where a word made may be the fd or file the launched command reads (#5492).
  // `builtin` runs the builtin its operands name, `source` among them (`builtin . /dev/fd/{3..100}`).
  if (LAUNCHING_BASES.has(base) || base === 'builtin') return false;
  if (places.launcher < at) return false;
  // echo and printf print their operands for whatever reads their output, a shell among them (reconstructedScript).
  return !['xargs', 'find', 'watch', 'git', 'cp', 'mv', 'echo', 'printf'].includes(base);
}

// bash 5.2's brace_gobbler: the index in `text`, from `i`, of the unquoted `satisfy` at brace level 0, or -1. A
// backslash escapes the next character; quotes, `$( )` and `<( )` are passed over, and `${` raises the level
// without opening a group. A `{` that starts the text and is followed by `}` (or nothing) is passed over. Looking
// for `}`, one closes only after an unquoted `,` or `..` (not `..}`) at level 0, so `3{},Z}` is `3}` and `3Z`.
// Each character looked at is charged to the scan's budget: bash looks for a `}` again from each `{`.
// `shell` 'zsh' also closes on a `..` that a quoted or escaped dot makes, as zsh reads it after quote removal.
function braceGobble(text, i, satisfy, reading, shell = 'bash') {
  const start = i;
  let level = 0;
  let quoted = '';
  let commas = satisfy === '}' ? 0 : 1;
  let found = -1;
  // The last character left by quote removal: 'q' a quoted or escaped dot, 'u' an unquoted one, else ''.
  let dot = '';
  const zshDot = (now) => {
    if (shell === 'zsh' && satisfy === '}' && level === 0 && now !== '' && dot !== '' && (now === 'q' || dot === 'q')) commas++;
    dot = now;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '\\' && quoted !== "'") {
      zshDot(text[i + 1] === '.' ? 'q' : '');
      i += 2;
    } else if (c === '$' && text[i + 1] === '{' && quoted !== "'") {
      if (quoted === '') level++;
      i += 2;
    } else if (quoted !== '') {
      if (c === quoted) quoted = '';
      else zshDot(c === '.' ? 'q' : '');
      if (quoted === '"' && c === '$' && text[i + 1] === '(') i = findParenClose(text, i + 2, reading) + 1;
      else i++;
    } else if (c === '"' || c === "'" || c === '`') {
      quoted = c;
      i++;
    } else if ((c === '$' || c === '<' || c === '>') && text[i + 1] === '(') {
      i = findParenClose(text, i + 2, reading) + 1;
    } else if (c === satisfy && level === 0 && commas > 0) {
      if (c === '{' && i === 0 && (text[1] === undefined || text[1] === '}')) {
        i++;
      } else {
        found = i;
        break;
      }
    } else {
      if (c === '{') level++;
      else if (c === '}' && level > 0) level--;
      else if (satisfy === '}' && level === 0 && (c === ',' || (text.startsWith('..', i) && text[i + 2] !== '}'))) commas++;
      zshDot(c === '.' ? 'u' : '');
      i++;
    }
  }
  chargeScan(Math.min(i, text.length) - start + 1);
  return found;
}

// bash 5.2's expand_seqterm: `{x..y[..step]}` of two integers or two letters, as { letters, from, to, by,
// width, count }, or undefined when `amble` is not one (the group is then literal). An integer end with a
// leading zero pads every value to the wider end (`{01..100}` is 001 … 100).
function braceSequence(amble) {
  const m = /^(?:([+-]?\d+)\.\.([+-]?\d+)|([A-Za-z])\.\.([A-Za-z]))(?:\.\.([+-]?\d+))?$/.exec(amble);
  if (m === null) return undefined;
  const INTMAX = (1n << 63n) - 1n;
  const int = (t) => {
    const v = BigInt(t);
    return v > INTMAX || v < -INTMAX - 1n ? undefined : v;
  };
  const step = m[5] === undefined ? 1n : int(m[5]);
  const from = m[1] !== undefined ? int(m[1]) : BigInt(m[3].charCodeAt(0));
  const to = m[1] !== undefined ? int(m[2]) : BigInt(m[4].charCodeAt(0));
  if (step === undefined || from === undefined || to === undefined) return undefined;
  const by = step === 0n ? 1n : (step < 0n ? -step : step);
  let width = 0;
  if (m[1] !== undefined) {
    const zeroLed = (t) => (t.length > 1 && t[0] === '0') || (t.length > 2 && t[0] === '-' && t[1] === '0');
    if (zeroLed(m[1]) || zeroLed(m[2])) width = Math.max(m[1].length, m[2].length);
  }
  return { letters: m[1] === undefined, from, to, by, width, count: (to > from ? to - from : from - to) / by + 1n };
}

// zsh 5.9's bracechardots and numeric ranges (glob.c), on an amble once its quotes are removed: two characters
// around `..` (`-..9`, `'%'..9`, `a...`) are the characters between them by code point (braceSequence's shape,
// with `quote`); else `[-]digits..[-]digits[..[-]digits]` with a digit first or last is a numeric range in which a
// bare `-` is 0 (`{-..10}`), or ZSH_UNBRACED when an end is missing or the step is 0 (`{..5}` is `..5`); else
// undefined.
const ZSH_UNBRACED = Symbol('zsh drops the braces');
function zshSequence(amble, reading) {
  const spliced = bracesSpliced;
  bracesSpliced = false;
  let tokens;
  try {
    ({ tokens } = tokenize(`x${amble}`, reading));
  } finally {
    bracesSpliced = spliced;
  }
  if (tokens.length !== 1 || tokens[0].kind !== 'word') return undefined;
  const text = tokens[0].text.slice(1);
  const chars = [...text];
  // Two digits make the same words either way; read as numbers, they compare equal to bash's (zshReadsApart).
  if (chars.length === 4 && chars[1] === '.' && chars[2] === '.' && !/^\d\.\.\d$/.test(text)) {
    const from = BigInt(chars[0].codePointAt(0));
    const to = BigInt(chars[3].codePointAt(0));
    return { letters: true, quote: true, from, to, by: 1n, width: 0, count: (to > from ? to - from : from - to) + 1n };
  }
  const m = /^(-?\d*)\.\.(-?\d*)(?:\.\.(-?\d*))?$/.exec(text);
  if (m === null || !/^\d|\d$/.test(text)) return undefined;
  if (m[1] === '' || m[2] === '' || m[3] === '' || /^-?0*$/.test(m[3] || '1')) return ZSH_UNBRACED;
  return zshNumbers(m[1], m[2], m[3]);
}

// Whether zsh's reading `z` of an amble (zshSequence) makes other words than bash's sequence `seq`, undefined
// when bash leaves the group as written. Where both read numbers they read the same ends and step, so only the
// order can differ, and it starts the words elsewhere (`{0..-5..-3}` is `0 -3` to bash, `-3 0` to zsh); a reading
// zsh drops the braces of (ZSH_UNBRACED) has no `from`. Zero padding changes no word into a file name or option.
function zshReadsApart(z, seq) {
  return z !== undefined && (seq === undefined || z.from !== seq.from);
}

// zsh's numeric range of the texts `a`, `b` and the step `c` (zstrtol reads a bare `-` as 0): the values step
// down from the higher end, which a step past 1 first moves to land on the lower when `a` is lower; the step's
// sign and a higher `a` each reverse the order. zsh's zero padding is left out (zshReadsApart).
function zshNumbers(a, b, c) {
  const num = (t) => (t === '-' ? 0n : BigInt(t));
  let lo = num(a);
  let hi = num(b);
  let by = c === undefined ? 1n : num(c);
  let rev = by < 0n;
  if (rev) by = -by;
  if (lo > hi) {
    [lo, hi] = [hi, lo];
    rev = !rev;
  } else {
    hi -= (hi - lo) % by;
  }
  lo = hi - ((hi - lo) / by) * by; // the values step down from `hi`
  return { letters: false, from: rev ? hi : lo, to: rev ? lo : hi, by, width: 0, count: (hi - lo) / by + 1n };
}

// bash's mkseq: the values of a sequence (braceSequence), or null past MAX_GLOB_ALTERNATIVES. zsh's characters
// (`quote`) are each a word of their own, so one the shell would read as more than text is single-quoted.
function braceSequenceValues({ letters, quote, from, to, by, width, count }) {
  if (count > BigInt(MAX_GLOB_ALTERNATIVES)) return null;
  chargeScan(Number(count) * (width + 1)); // before the padding is made
  const format = (v) => {
    if (letters && quote) {
      const ch = String.fromCodePoint(Number(v));
      if (BRACE_PLAIN_CHAR_RE.test(ch)) return ch;
      return ch === "'" ? `"'"` : `'${ch}'`;
    }
    if (letters) return String.fromCharCode(Number(v));
    const digits = (v < 0n ? -v : v).toString();
    return v < 0n ? `-${digits.padStart(width - 1, '0')}` : digits.padStart(width, '0');
  };
  const values = [];
  for (let v = from; to >= from ? v <= to : v >= to; v += to >= from ? by : -by) values.push(format(v));
  return values;
}

// #5518: bash 5.3 runs the command of `${ cmd; }` and `${| cmd; }` in the current shell, as ksh93 does the first.
// The scans run once more with `funsubs` set when one met such an opener (funsubSeen), and tokenize then reads each as the
// `$( )` it is to this guard. The scans before that read the text as they always did, so nothing they deny is allowed.
// One in an unquoted `${x:-…}` is not read, as a `$( )` there is not.
const FUNSUB_RE = /\$(?:\\\n)*\{(?:\\\n)*[ \t\n|]/;
const FUNSUB_OPENER_RE = /\$(?:\\\n)*\{((?:\\\n)*)[ \t\n|]/g;
let funsubs = null; // while that scan runs, the texts already rewritten, as commands and as heredoc bodies
let funsubSeen = false;

// `str` with each function substitution written as `$( )`. The walk reads a copy with every opener written `$(`, and only
// those its readers step into, so none in a comment, a quote or a quoted heredoc's body, are written so in the result. In
// a heredoc body quotes are text, and `\${ ` counts too: a shell that is fed the body runs it.
function funsubsAsSubstitutions(str, isBody) {
  const done = isBody ? funsubs.bodies : funsubs.commands;
  let out = done.get(str);
  if (out !== undefined) return out;
  const marked = str.split('');
  const ctx = { orphans: [], depth: 0, reading: 'bash', funsubs: new Map() };
  for (const m of str.matchAll(FUNSUB_OPENER_RE)) {
    let run = m.index;
    let odd = true; // `$$` is the PID, so it opens none, also with a backslash-newline between the two
    for (let k = run; ;) {
      if (continuationBefore(str, k)) k -= 2;
      else if (str[k - 1] === '$') { run = --k; odd = !odd; } else break;
    }
    if (escapedAt(str, run) ? odd && !isBody : !odd) continue;
    const last = m.index + m[0].length - 1;
    const brace = last - m[1].length - 1;
    // A backslash-newline after the `$` goes in front of it here: the readers know `$(` only as two characters in a row.
    for (let i = m.index; i < brace - 1; i++) marked[i] = str[i + 1];
    marked[brace - 1] = '$';
    marked[brace] = '(';
    if (str[last] === '|') marked[last] = ' ';
    ctx.funsubs.set(brace + 1, -1);
  }
  const text = marked.join('');
  for (let i = 0; i < text.length;) i = (isBody ? bodyStep : scanCommandParenClose)(text, i, ctx) + 1;
  out = str.split('');
  for (const [start, close] of ctx.funsubs) {
    if (close === -1) continue;
    const bar = afterContinuations(str, start);
    out[start - 1] = '(';
    if (str[bar] === '|') out[bar] = ' ';
    if (close < str.length) out[close] = ')'; // an unclosed one is read to the end, as an unclosed `$(` is
  }
  out = out.join('');
  done.set(str, out);
  return out;
}

// The last character of what starts at `i` in a heredoc body: a substitution, a backquote span, an escape or itself.
function bodyStep(text, i, ctx) {
  spanStep(1);
  const paren = dollarParenAt(text, i, 'bash');
  if (paren !== -1) return readParenClose(text, paren + 1, ctx);
  if (text[i] !== '`') return text[i] === '\\' && text[i + 1] !== '$' ? i + 1 : i;
  const end = backtickEnd(text, i + 1);
  return end === -1 ? text.length : end;
}

// Tokens: { kind: 'word'|'op'|'sep', text, quoted: 'none'|'single'|'double', seg }.
// `op` tokens carry `read` (an input redirect) and `dup` (`>&N`, consumes no
// target). Nested command strings are collected separately. `unreadable` is
// `{ code, text }` for the first `$'…'` word of the ANSI-C reading that has
// no value to check — it never closes, or it does not decode — else null.
function tokenize(str, reading) {
  if (FUNSUB_RE.test(str)) {
    funsubSeen = true;
    if (funsubs !== null) str = funsubsAsSubstitutions(str, false);
  }
  const tokens = [];
  const nested = [];
  // #6584: the text of a substitution is read by the span's shell, bash 5's prefix rule included.
  const consumeBodies = heredocPrefixEnds && tokenizingSpanBody ? consumeHeredocBodiesPrefix : consumeHeredocBodies;
  let buf = '';
  let quoted = 'none';
  let hasWord = false;
  // #6282: whether the word's first character, and any glob or brace character in it, is outside quotes, so the
  // shell may expand the word into other words (nameOnlyOperandIndices).
  let leadUnquoted = false;
  let globUnquoted = false;
  let braceUnquoted = false;
  // #6650: whether the word holds a `$` the shell expands, unquoted or in double quotes.
  let dollarBare = false;
  let dollarDq = false;
  let seg = 0;
  let heredocs = [];
  // The index in `heredocs` of the first one that no line has ended.
  let heredocHead = 0;
  let orphanQueue = [];
  let expectTag = null;
  let unreadable = null;
  let escaped = false;
  // Under the further reading only: whether the next word stands where bash
  // takes an assignment, which is where bash reads a subscript whole
  // (subscriptClose): a command's start, after a reserved word, `time -p` or an
  // assignment, and after a redirection only while nothing but redirections
  // came before it (bash's PST_REDIRLIST: `>f a[x y]=1 cmd` joins, `A=b >f
  // a[x y]=1 cmd` runs `a[x`). A reserved word counts only before any
  // assignment or redirection (`x=1 if …` runs a program named `if`). An
  // unclosed subscript ends bash's parse.
  let atCommandStart = true;
  let onlyRedirects = true;
  let reservedOk = true;
  let redirectTarget = false;
  // The rest of the further reading's state, in one object a closure below
  // holds, so it lives outside tokenize's stack frame: `afterTime` is 1 after
  // `time` and 2 after `time -p`; `closes` holds the `)` closing each `((`'s
  // inner paren (dparenClose); `subscriptsOpen` turns false at an unclosed
  // subscript, which ends bash's parse; `close` is scratch for the subscript
  // just read. The rest belong to collectArithmetic and queueDashRest (#6132).
  const further = {
    afterTime: 0,
    closes: new Map(),
    arithmeticTo: 0,
    lastQuote: null,
    bracketsOpen: true,
    restQueued: false,
    dashQueued: false,
    subscriptsOpen: true,
    close: -1,
  };
  // #6282: how many nested bodies were collected before the current word, so a word that held a `$( )` or backtick
  // span, which leaves no text in it, is marked `substituted` (segmentFeeds, stageOutput).
  let nestedMark = 0;
  orphanHeredocs = [];
  // #6142: where the word being read starts and ends in `str`; whether an unquoted `{` was in it, and then an
  // unquoted `,` or `.`, without which bash expands no group in it; and its `$'…'` spans and line
  // continuations, which bash has resolved before it expands braces (braceRawWord).
  let wordStart = 0;
  let wordEnd = 0;
  let braceOpen = false;
  let braceSplit = false;
  let braceDepth = 0; // unquoted `{` the word has not closed with a `}`, as zsh pairs them
  const rawEdits = [];
  // Whether every word so far in the segment is an assignment, and whether the words are an array's elements
  // (`arr=(…)`): bash and zsh make no words of an assignment's braces, and an array's are values (#6142).
  let assignsOnly = true;
  let inArray = false;

  const flush = () => {
    const substituted = nested.length > nestedMark;
    nestedMark = nested.length;
    if (!hasWord) return;
    if (expectTag) {
      // Record the current seg (still the `<<` segment — flush runs before the
      // newline sep increments it) so pass 2 can attach the body to the shell.
      heredocs.push({ tag: buf, quoted: quoted !== 'none', stripTabs: expectTag.stripTabs, seg, fd: expectTag.fd });
      expectTag = null;
    } else {
      // zsh keeps a `\0` escape's NUL in the word and hands a command the
      // word cut there: `$'.env\0'x` is `.env` to zsh, `.envx` to bash.
      const nul = reading === 'zsh' ? buf.indexOf('\0') : -1;
      const text = nul === -1 ? buf : buf.slice(0, nul);
      const raw = braceOpen ? braceRawWord(str, wordStart, wordEnd, rawEdits) : '';
      // zsh reads `..` after quote removal, so a quoted dot can make a group too (`{-'..'0}`).
      const split = braceSplit || raw.includes('.');
      if (split) braceWordSeen = true;
      // bash goes on with the word past a CR, a `<(…)` or `>(…)` (`{<(true),.env}` is the substitution and
      // `.env`), and an extglob or zsh glob `(…)` takes it on as a pattern (`{.env,x}?(y)` matches `.env`), so a
      // word the split here leaves a group open in, or whose group runs into a `(`, is not read, in any scan. A
      // lone `{` before a `(…)` that a blank or an operator ends is a group keyword (`{(echo hi); }`), else zsh's
      // group (`{(x),.env}`); a brace word with no group in it (`{type}(…)`) stays one word.
      const after = str[wordEnd];
      let paren = false;
      if (after === '(' && raw === '{') {
        const close = findParenClose(str, wordEnd + 1, reading);
        // A reading charges what findParenClose reads; the plain one does not, so this caller charges it.
        const read = Math.min(close, str.length) - wordEnd;
        if (!reading && closeByCount) chargeReader(read);
        helperSteps += read;
        paren = close >= str.length || /^[^ \t\n;&|)]/.test(str.slice(close + 1, close + 2));
      } else if (after === '(') {
        paren = split || braceDepth > 0;
      }
      const cut = braceOpen && (paren || ((after === '\r' || /^[<>]\(/.test(str.slice(wordEnd, wordEnd + 2)))
        && braceGroupOpen(raw, reading)));
      assignsOnly = assignsOnly && ASSIGNMENT_PREFIX_RE.test(str.slice(wordStart, wordEnd));
      let words = cut ? BRACE_UNREADABLE : split && bracesSpliced ? braceWords(raw, reading) : undefined;
      // An assignment's or array element's words are values, never run or read: past the budget they stand as written.
      if ((assignsOnly || inArray) && (words === null || words === BRACE_PAST_BUDGET)) words = undefined;
      // #6282's marks for a word as written. The words a group makes are the shell's own, so they keep only the
      // glob and substitution marks: the scan of the word as written ran first, with the brace marks.
      const brace = braceUnquoted && (buf.includes(',') || buf.includes('..'));
      const marks = { leadUnquoted, globUnquoted: globUnquoted || brace, braced: brace, substituted, dollarBare, dollarDq };
      // A backslash quotes too: `\while` is a command, not a reserved word (#5492).
      if (escaped) marks.escaped = true;
      const prev = tokens[tokens.length - 1];
      if (words === undefined) {
        tokens.push({ kind: 'word', text, quoted, seg, ...marks });
      } else if (words === BRACE_PAST_BUDGET) {
        tokens.push({ kind: 'word', text, quoted, seg, ...marks, braceOverBudget: true });
      } else if (words === null || words === BRACE_UNREADABLE) {
        if (unreadable === null) unreadable = { code: words === null ? 'glob-too-complex' : 'brace-word-unreadable', text };
        tokens.push({ kind: 'word', text, quoted, seg, ...marks });
      } else if (prev !== undefined && prev.kind === 'op' && !prev.dup) {
        // A redirect's target stays one word; the scan judges its alternatives where it judges the target.
        tokens.push({ kind: 'word', text, quoted, seg, ...marks, braceAlts: words.map((w) => w.text) });
      } else {
        for (const w of words) {
          tokens.push({ kind: 'word', text: w.text, quoted: w.quoted, seg, leadUnquoted, globUnquoted, substituted, dollarBare, dollarDq });
          if (escaped) tokens[tokens.length - 1].escaped = true;
        }
      }
      if (furtherReading) noteCommandPosition();
    }
    buf = '';
    quoted = 'none';
    hasWord = false;
    escaped = false;
    braceOpen = false;
    braceSplit = false;
    braceDepth = 0;
    rawEdits.length = 0;
    leadUnquoted = globUnquoted = braceUnquoted = dollarBare = dollarDq = false;
  };
  // The word in `buf`, just pushed, moves the further reading's command position.
  const noteCommandPosition = () => {
    const wasAfterTime = further.afterTime;
    further.afterTime = 0;
    if (redirectTarget) {
      redirectTarget = false;
      reservedOk = false;
      if (!onlyRedirects) atCommandStart = false;
    } else if (!atCommandStart) {
      // the command word is behind us
    } else if (reservedOk && quoted === 'none' && ASSIGNMENT_PREFIX_WORDS.has(buf)) {
      onlyRedirects = true;
      further.afterTime = buf === 'time' ? 1 : 0;
    } else if (wasAfterTime === 1 && quoted === 'none' && buf === '-p') {
      further.afterTime = 2;
    } else if (wasAfterTime !== 0 && quoted === 'none' && buf === '--') {
      // `time -p --` and `time --` still take a command
    } else if (FURTHER_ASSIGNMENT_RE.test(buf)) {
      onlyRedirects = false;
      reservedOk = false;
    } else {
      atCommandStart = false;
    }
  };
  // #6438: `{` and `}` are reserved words, which open or close a group only where a command may start. Anywhere else they
  // are ordinary words (`printf '%s|' cat { x }` prints `cat|{|x|}|`; `cat { .env` runs cat on `{` and `.env`), so the word
  // after one is an operand, not a new command. A command may start at the start of a segment and past what can stand
  // before a command: the reserved words that precede one (`then { cat .env; }`, `! {`), a redirection with its target
  // (zsh runs `>out { cat .env; }`), an assignment (zsh runs `A=1 { cat .env; }`), and the heads that take a compound
  // body after their own words (`function f {`, `coproc P {`, `time -p {`). Whatever is unclear is a group: the cost of a
  // wrong group is a false positive, the cost of a wrong word is a secret read the guard no longer sees.
  // The segment's first command word is found once, incrementally, so a run of lone braces is read in linear time.
  let headSeg = -1;
  let headScanned = 0;
  let headWord = null;
  let headSkipTarget = false;
  let headCondition = false;
  // Groups opened and not yet closed: a `}` inside one closes it wherever it stands (zsh: `{ echo x } always { … }`), so it
  // is a word only at depth 0 (`cat } .env`, `echo } done`).
  let groupDepth = 0;
  const braceStartsGroup = () => {
    if (headSeg !== seg) {
      headSeg = seg;
      headWord = null;
      headCondition = false;
      headScanned = tokens.length;
      while (headScanned > 0 && tokens[headScanned - 1].seg === seg) headScanned--;
      // `>&out`: the `&` after a redirection ends a segment here, and the word after it is that redirection's target.
      headSkipTarget = headScanned >= 2 && tokens[headScanned - 1].kind === 'sep' && tokens[headScanned - 1].text === '&' &&
        tokens[headScanned - 2].kind === 'op' && !tokens[headScanned - 2].dup;
    }
    while (headWord === null && headScanned < tokens.length) {
      const token = tokens[headScanned++];
      if (token.kind === 'op') {
        headSkipTarget = !token.dup;
      } else if (token.kind === 'word') {
        if (headSkipTarget) headSkipTarget = false;
        else if (token.quoted === 'none' && RESERVED_BEFORE_COMMAND.has(token.text)) {
          if (CONDITION_WORDS.has(token.text)) headCondition = true;
        } else if (ASSIGNMENT_PREFIX_RE.test(token.text)) continue;
        else headWord = token;
      }
    }
    // zsh also takes a `{` body after a condition (`if true { … }`) or after a compound head's own words.
    return headWord === null || headCondition || (headWord.quoted === 'none' && COMPOUND_BODY_HEADS.has(headWord.text));
  };
  // Emit a heredoc token per consumed body (quoted included): the body is the stdin script only a shell interpreter
  // runs, kept out of `words`. Returns the index just past the last terminator line.
  const emitHeredocBodies = (r) => {
    for (const b of r.bodies) {
      tokens.push({ kind: 'heredoc', text: b.body, quoted: b.quoted, seg: b.seg, fd: b.fd, ...(b.stripTabs && { stripTabs: true }) });
      if (!b.quoted) {
        const body = funsubs === null ? b.body : funsubsAsSubstitutions(b.body, true);
        if (shellSpans || heredocLinesJoined) collectShellSpans(body, nested); else collectSubstitutions(body, nested, reading); // bash expands $( ) here
        orphanHeredocs = [];
      }
    }
    return r.end;
  };
  // The operator text ends segment `seg`; pass 2 reads it to tell `a | bash`
  // (pipe inference) from `a || bash` and to skip grouping seps.
  const sep = (text) => {
    flush();
    const last = tokens[tokens.length - 1];
    if (text === '(') inArray = last !== undefined && last.kind === 'word' && ASSIGNMENT_PREFIX_RE.test(last.text);
    else if (text === ')') inArray = false;
    assignsOnly = true;
    tokens.push({ kind: 'sep', text, quoted: 'none', seg, at: i });
    seg++;
    atCommandStart = true;
    onlyRedirects = true;
    reservedOk = true;
    further.afterTime = 0;
    redirectTarget = false;
  };
  const op = (text, read, dup) => {
    tokens.push({ kind: 'op', text, quoted: 'none', seg, read, dup });
    if (!dup) redirectTarget = true;
  };

  const firstBraceReading = firstBraceTexts.has(str);
  let nestedCloseSteps = NESTED_CLOSE_STEPS;
  let bashCloseNever = false;
  let firstBraceQueued = false;
  let arithEnd = 0; // #6116: up to here a `<<` is a shift (arithmeticReading)
  let i = 0;
  while (i < str.length) {
    if (arithmeticReading && i >= arithEnd) arithEnd = arithmeticEnd(str, i, further);
    // #5515: heredocs a span just closed on this line wait for the next newline, ahead of any opened later.
    if (orphanHeredocs.length) {
      orphanQueued = true;
      for (const tag of orphanHeredocs) {
        const entry = { tag: tag.tag, quoted: tag.quoted, stripTabs: tag.stripTabs, seg, done: false };
        heredocs.push(entry);
        orphanQueue.push(entry);
      }
      orphanHeredocs = [];
    }
    const ch = str[i];
    if (hasWord) wordEnd = i;
    else wordStart = i;
    if (ch === '$' && str[i + 1] !== "'" && str[i + 1] !== '"') dollarBare = true;

    // A run of `$` under any reading but the plain one: dollar-quoting (none
    // under dash's), tested before the plain quote branches (see the
    // dollar-quoting section above), then the run's pairing. The plain
    // reading reads `$` as it did before #5255.
    if (reading && ch === '$') {
      const run = dollarRun(str, i);
      if (run.atQuote) {
        // The `$` run up to the quote, without its line continuations; the
        // `$` that owns the quote is dropped, the rest is literal word text
        // (zsh's `$$'x'` keeps both: the PID, then the span). A heredoc tag
        // is not expanded, so there the opener takes one `$` (ansiCTagWord).
        const opener = ownsQuote(run, str, reading) || (expectTag !== null && opensAnsiC(run, str, reading));
        const literal = '$'.repeat(run.dollars - (opener ? 1 : 0));
        if (literal) { hasWord = true; buf += literal; }
        if (opensAnsiC(run, str, reading)) {
          hasWord = true;
          if (quoted === 'none') quoted = 'single';
          // A span that bash reads as a plain quote after a PID (an even run,
          // under zsh's reading) never denies for want of a value: `$$'x'` is
          // the PID and a plain quote, as #5255 requires, so the bash reading
          // judges `echo $$'x\'; ls`. Secret reads in the span's word still
          // count (it can still report them).
          const noValue = (code) => {
            if (unreadable === null && run.owned) unreadable = { code, text: quoteExcerpt(str, run.end - 1) };
          };
          const end = ansiCQuoteEnd(str, run.end);
          if (end === -1) {
            noValue('ansi-c-unterminated');
            i = str.length;
            continue;
          }
          const decoded = decodeAnsiC(str.slice(run.end + 1, end), reading);
          if (decoded === null) {
            noValue('ansi-c-undecodable');
          } else {
            buf += decoded;
            rawEdits.push(i, end + 1, (literal ? `'${literal}'` : '') + `'${decoded.replace(/'/g, "'\\''")}'`);
          }
          i = end + 1;
          continue;
        }
        // A plain quote after the PID, or `$"…"` — `"…"` to bash, `$` and
        // `"…"` to zsh and dash: the quote branches below take it from here.
        i = run.end;
        continue;
      }
      const math = str[run.end] === '[' ? zshMathEnd(str, run.end, reading) : -1;
      if (math !== -1) {
        hasWord = true;
        buf += str.slice(i, math + 1);
        collectSubstitutions(str.slice(run.end + 1, math), nested, reading); // zsh expands them
        i = math + 1;
        continue;
      }
      // Any other run. bash (and dash) pair it left to right, so an even run
      // is all PIDs and the `{` or `(` after it is a literal: bash runs the
      // rest of `echo $${; cat .env`. zsh's lexer instead opens a `${…}` after
      // the run whatever its length and splits it into PID and text only when
      // it expands it: zsh runs the read in `echo $${x #}; cat .env`, where
      // bash and dash read a comment. So bash's and dash's readings pair; under
      // zsh's the last `$` goes to the `$(` / `${` branches below, as before. A
      // line continuation after that `$` is the main loop's to strip.
      if (!run.atQuote && run.dollars > 1) {
        hasWord = true;
        const odd = run.dollars % 2 === 1 || reading === 'zsh';
        buf += '$'.repeat(odd ? run.dollars - 1 : run.dollars);
        i = odd ? run.last : run.end;
        continue;
      }
    }
    if (ch === '$' && (!reading || reading === 'bash')) collectArithmetic(str, i, nested, further);

    if (ch === "'") {
      hasWord = true;
      if (quoted === 'none') quoted = 'single';
      const j = str.indexOf("'", i + 1);
      const end = j === -1 ? str.length : j;
      buf += str.slice(i + 1, end);
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      hasWord = true;
      if (quoted === 'none') quoted = 'double';
      i++;
      while (i < str.length && str[i] !== '"') {
        if (str[i] === '$' && str[i + 1] !== '"') dollarDq = true;
        if (!reading && expectTag === null && str[i] === '$') queueDashRest(str, i, nested, further);
        const el = dqElement(str, i, reading, expectTag !== null, nested, true);
        buf += el.text;
        i = el.next;
      }
      i++;
      continue;
    }

    if (ch === '\\') {
      if (str[i + 1] === '\n') {
        const at = i;
        i += 2; // line continuation
        // #5515: bash reads the body of a heredoc a closed `$( )` left waiting from the next input line, even when the
        // newline before it is a continuation (`echo $(cat <<A) x; cat <<B\`, `A`, `C`, `body`, `BC`): the word goes on
        // after the body.
        if (orphanQueue.length) {
          const orphans = orphanQueue;
          orphanQueue = [];
          const r = consumeBodies(str, i, orphans);
          // #6584: one that a prefix line left waiting stays pending, and is read after the next newline.
          const ended = r.next ?? orphans.length;
          for (let k = 0; k < ended; k++) orphans[k].done = true;
          helperSteps += orphans.length;
          i = emitHeredocBodies(r);
        }
        // #6142: bash's brace expansion sees the word without the continuation, or the body read after it.
        if (hasWord) rawEdits.push(at, i, '');
        continue;
      }
      hasWord = true;
      escaped = true;
      if (i + 1 < str.length) buf += str[i + 1];
      i += 2;
      continue;
    }

    if (dollarDollarIsAWord && ch === '$' && str[i + 1] === '$') {
      hasWord = true;
      buf += '$$';
      i += 2;
      continue;
    }

    // #5945: in a heredoc tag word a `\<newline>` between `$` and `(` is deleted first (`E$\<newline>(x)F` is `E$(x)F`).
    const tagParen = ch === '$' && expectTag && heredocTagsAsWords ? afterContinuations(str, i + 1) : i + 1;
    if (ch === '$' && str[tagParen] === '(') {
      hasWord = true;
      const e = expectTag ? findTagSpanClose(str, tagParen + 1, reading) : findParenClose(str, tagParen + 1, reading);
      pushParenSpan(nested, str.slice(tagParen + 1, e));
      if (!expectTag) pushSubshellReading(nested, str, tagParen, e, reading);
      if (expectTag && heredocTagsAsWords) buf += '$' + str.slice(tagParen, e + 1); // #5513: the tag is taken literally
      i = e + 1;
      continue;
    }

    if (ch === '$' && str[i + 1] === '{') {
      hasWord = true;
      // A heredoc tag is not expanded, so dash ends one at the next metacharacter
      // whatever follows (`<<${;cat .env` runs the read, `<<${;cat .env #}` too).
      if (expectTag && heredocTagsAsWords && heredocBraceTags && reading !== 'bash' && reading !== 'zsh') {
        braceTagRead = true;
        buf += '${';
        i += 2;
        continue;
      }
      const inner = [];
      let j = reading ? ansiCBraceClose(str, i + 2, reading, inner, false) : str.indexOf('}', i);
      // The plain reading closes at the first `}`. A quote or a nested `${` before it means that `}` may belong to an
      // inner expansion (`${V:+"${V##*}"}`): the stray quote that follows would swallow the rest of the line into one
      // word, falsely denying it and hiding what comes after (#6899). Read it as bash does; fall back if it never closes.
      // The as-before reading (readAsBefore) ends at the first `}` the same way, so it takes the same step: otherwise a
      // command holding a reading trigger would be denied under it for the shape the plain reading now allows.
      // A heredoc tag is not expanded, so it is left to the first-brace close it always had. An expansion the bash close
      // did not find (`bashCloseNever`: it never closes, or closes past NESTED_CLOSE_WINDOW) ends the retries in this call,
      // later shapes included: they keep the first-brace close they had before #6899, which keeps the cost of unclosed
      // `${"}` shapes linear in the command, as the budgets for them assume. The cost is that a shape after an unclosed one
      // (`${x:-it's}; ${V:+"${V##*/}"}`) is not read as bash does either.
      if ((!reading || asBefore) && !expectTag && !bashCloseNever && !firstBraceReading && nestedCloseSteps > 0 && j !== -1 && /["']|\$\{/.test(str.slice(i + 2, j))) {
        const quoted = [];
        const wasBefore = asBefore;
        asBefore = false;
        let closed;
        // The plain reading charges the readers nothing, so this look spends an allowance of its own (nestedCloseSteps, per
        // call) and puts the readers' budget back: a command that spends it falls back to the first-brace close it had.
        const savedSteps = readerSteps;
        const savedSpent = readerSpent;
        readerSteps = nestedCloseSteps;
        readerSpent = false;
        try {
          // Only a close within NESTED_CLOSE_WINDOW characters is looked for: the shapes this exists for close within a
          // line, and reading further would run the shell readings' machinery over the whole tail on the plain reading.
          closed = ansiCBraceClose(str.slice(0, i + 2 + NESTED_CLOSE_WINDOW), i + 2, 'bash', quoted, false);
          nestedCloseSteps = readerSteps;
        } catch (e) {
          if (e !== SCAN_BUDGET_SPENT) throw e;
          closed = -1;
          nestedCloseSteps = 0;
        } finally {
          readerSteps = savedSteps;
          readerSpent = savedSpent;
          asBefore = wasBefore;
        }
        if (closed === -1) bashCloseNever = true;
        if (closed !== -1) {
          // A shell that ends the word at the first `}` (the plain reading's own end) runs what follows it: that text is
          // scanned too, so the later close cannot hide a read the earlier one exposes (`"${x%'$(${y:-"}"}'}"cat .env`).
          // Once per call: a shell reads every such shape the same way, so the first one's remainder stands for the rest,
          // and queueing each shape's remainder rescans the tail once per shape (quadratic, then exponential, in their number).
          if (closed !== j && !firstBraceQueued) {
            firstBraceQueued = true;
            const remainder = str.slice(j + 1);
            firstBraceTexts.add(remainder);
            nested.push(remainder);
          }
          j = closed;
          inner.push(...quoted);
        }
      }
      if (j !== -1) for (const cmd of inner) nested.push(cmd);
      const k = j === -1 && reading && !asBefore ? str.indexOf('}', i) : j;
      const e = k === -1 ? str.length - 1 : k;
      buf += str.slice(i, e + 1);
      i = e + 1;
      continue;
    }

    if (ch === '`') {
      hasWord = true;
      const j = backtickEnd(str, i + 1);
      const e = j === -1 ? str.length : j;
      const raw = str.slice(i + 1, e);
      pushBacktickBody(nested, raw);
      // The plain reading ends a double-quoted word at a quote nested in a `${…}`, so a backtick the shell reads inside
      // double quotes lands here: its `\"` loses the backslash there, so both texts are scanned (#6433).
      if (backtickBody(raw, true) !== backtickBody(raw)) pushBacktickBody(nested, raw, true);
      if (expectTag && heredocTagsAsWords) buf += str.slice(i, e + 1); // #5513: the tag is taken literally
      i = e + 1;
      continue;
    }

    if ((ch === '<' || ch === '>') && str[i + 1] === '(') {
      flush();
      const e = findParenClose(str, i + 2, reading);
      const inner = str.slice(i + 2, e);
      nested.push(inner);
      // Emit a word carrying the inner script so a shell / `source` operand
      // (`sh <(echo 'cat .env')`) can reconstruct it; the bare nested recursion
      // above only sees `echo …`, whose operands are not read.
      tokens.push({ kind: 'word', text: str.slice(i, e + 1), quoted: 'none', seg, procsub: inner });
      nestedMark = nested.length;
      i = e + 1;
      continue;
    }

    if (ch === '\n') {
      sep('\n');
      i++;
      if (heredocs.length) {
        const consume = heredocLinesJoined ? consumeHeredocBodiesJoined : consumeBodies;
        // The prefix reading ends one body a line and keeps the rest waiting (#6584), so it takes the queue from its
        // head; the other readings end every one.
        const r = consume === consumeHeredocBodiesPrefix
          ? consume(str, i, heredocs, heredocHead)
          : consume(str, i, heredocs.slice(heredocHead).filter((h) => !h.done));
        heredocHead = consume === consumeHeredocBodiesPrefix ? r.next : heredocs.length;
        if (heredocHead >= heredocs.length) {
          heredocs = [];
          heredocHead = 0;
        }
        orphanQueue = [];
        i = emitHeredocBodies(r);
        nestedMark = nested.length;
      }
      continue;
    }

    // #5513: a CR is not a bash metacharacter, so inside a heredoc tag it is part of the word
    // (a CRLF command's terminator line is `EOF` + CR).
    if (ch === '\r' && expectTag && hasWord && heredocTagsAsWords) {
      buf += ch;
      i++;
      continue;
    }

    if (ch === ' ' || ch === '\t' || (ch === '\r' && crIsWhitespace)) {
      flush();
      i++;
      continue;
    }

    if (ch === '#' && !hasWord && !(zshGrouping && str[i - 1] === '(')) {
      const j = str.indexOf('\n', i);
      i = j === -1 ? str.length : j;
      continue;
    }

    if (ch === '<' || ch === '>' || (ch === '&' && str[i + 1] === '>')) {
      let fd = '';
      // A `{name}` word right before it opens a new fd (`{fd}<<< x`); it stays a word in the plain reading, and the op
      // records it (#5492).
      const namedFd = hasWord && quoted === 'none' && !escaped && /^\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(buf) ? buf : '';
      // Under the further reading a named fd is no word, as bash reads it, and only right before `<` or `>`
      // (`{fd}&>f` keeps `{fd}` a word); zsh takes `{fd}&>f` too, with no subscript, in the pass namedFdBeforeAmp
      // marks. bash tests the raw word, so a quote, a backslash or a substitution in it (`{f\d}`) leaves a word.
      const ampNamedFd = ch === '&' && hasWord && quoted === 'none' && furtherReading && !buf.includes('[')
        && isNamedFd(buf) && isRawWordBefore(str, i, buf);
      if (ampNamedFd && !namedFdBeforeAmp) namedFdAmpSeen = true;
      // A backslash in it makes it a plain word (`\2<f` is the operand `2` and a redirect), as a quote does.
      if (hasWord && quoted === 'none' && !escaped
          && (/^\d+$/.test(buf)
            || (furtherReading && ch !== '&' && isNamedFd(buf) && isRawWordBefore(str, i, buf))
            || (namedFdBeforeAmp && ampNamedFd))) {
        fd = buf;
        buf = '';
        hasWord = false;
        rawEdits.length = 0; // a digit-only word holds no brace, but may hold a line continuation
        leadUnquoted = globUnquoted = braceUnquoted = false;
      } else {
        const before = tokens.length;
        flush();
        // Only the word this flush pushed; a heredoc tag (`<<{fd}<<<`) pushes none.
        if (namedFd && tokens.length === before + 1 && tokens[before].kind === 'word') tokens[before].namesFd = true;
      }
      let j = i;
      let text;
      if (str.startsWith('<<<', j)) { text = '<<<'; j += 3; }
      else if (str.startsWith('<<-', j)) { text = '<<-'; j += 3; }
      else if (str.startsWith('<<', j)) { text = '<<'; j += 2; }
      else if (str.startsWith('&>>', j)) { text = '&>>'; j += 3; }
      else if (str.startsWith('&>', j)) { text = '&>'; j += 2; }
      else if (str.startsWith('>>', j)) { text = '>>'; j += 2; }
      else if (str.startsWith('>|', j)) { text = '>|'; j += 2; }
      else if (str.startsWith('<>', j)) { text = '<>'; j += 2; } // read-write: a read, and a write
      else { text = ch; j += 1; }
      if ((text === '<<' || text === '<<-') && i < arithEnd) { i = j; continue; }
      if ((text === '<<' || text === '<<-') && !namedFd && fd !== '' && fd !== '0' && tokens.length > 0) {
        const before = tokens[tokens.length - 1];
        if (!HEREDOC_AFTER.has(before)) HEREDOC_AFTER.set(before, new Set());
        HEREDOC_AFTER.get(before).add(fd);
      }
      // A here-document has no op token: what stands before one that is the command's stdin is marked, one time each.
      if ((text === '<<' || text === '<<-') && !namedFd && (fd === '' || fd === '0')) {
        for (let k = tokens.length - 1; k >= 0 && tokens[k].kind !== 'sep' && !BEFORE_HEREDOC.has(tokens[k]); k--) {
          BEFORE_HEREDOC.add(tokens[k]);
        }
      }
      if ((text === '<<' || text === '<<-') && !closeByCount) {
        i = readGrammarHeredoc(str, i + 2, heredocs, seg, reading);
        continue;
      }
      if (text === '<<' || text === '<<-') {
        expectTag = { stripTabs: text === '<<-', fd: fd || namedFd };
        i = j;
        continue;
      }
      let dup = false;
      if ((text === '<' || text === '>') && str[j] === '&' && /[\d-]/.test(str[j + 1] || '')) {
        let k = j + 1;
        while (k < str.length && /[\d-]/.test(str[k])) k++;
        text += str.slice(j, k);
        j = k;
        dup = true;
      }
      op(fd + text, text[0] === '<' && text !== '<<<', dup);
      if (namedFd) tokens[tokens.length - 1].namedFd = namedFd;
      i = j;
      continue;
    }

    // Lookahead first, THEN record the full operator, so `a || bash` reports
    // `||` (no pipe inference) and `a | bash` reports `|` (pipe inference).
    if (ch === ';') {
      let text = ';';
      i++;
      if (str[i] === ';') { text = ';;'; i++; }
      sep(text);
      continue;
    }
    if (ch === '|') {
      let text = '|';
      i++;
      if (str[i] === '|') { text = '||'; i++; }
      else if (str[i] === '&') { text = '|&'; i++; }
      sep(text);
      continue;
    }
    if (ch === '&') {
      let text = '&';
      i++;
      if (str[i] === '&') { text = '&&'; i++; }
      sep(text);
      continue;
    }
    if (ch === '(' && str[i + 1] === '(' && !hasWord) {
      const math = zshMathEnd(str, i + 1, reading);
      if (math !== -1) {
        collectSubstitutions(str.slice(i + 2, math - 1), nested, reading);
        i = math + 1;
        continue;
      }
    }
    if (ch === '(' || ch === ')') {
      if (ch === '(' && (!reading || reading === 'bash')) collectArithmetic(str, i, nested, further);
      sep(ch);
      i++;
      // `((` opens arithmetic, where bash reads no assignment, when a `))`
      // closes it; otherwise bash reads two subshells (parse_dparen), and a
      // command starts after them. The tokens are the same two seps either way.
      if (ch === '(' && furtherReading && str[i] === '(') {
        sep('(');
        i++;
        if (str[dparenCloseFor(str, i, further) + 1] === ')') atCommandStart = false;
      }
      continue;
    }
    if (zshGrouping && !expectTag && (ch === '{' || ch === '}')) {
      if (zshBraceIsSeparator(str, i, tokens, hasWord)) {
        sep(ch); // a `}` flushes the word it ends
      } else {
        // #6142: a brace in a word is zsh's brace expansion, so the word's groups are tracked as below.
        if (ch === '{') {
          braceOpen = true;
          braceDepth++;
        } else if (braceDepth > 0) {
          braceDepth--;
        }
        hasWord = true;
        buf += ch;
      }
      i++;
      continue;
    }

    // A brace where a heredoc tag is due is the tag (`<<}; cat .env` is tag `}`,
    // then the read), never a group: every shell takes a `{` there, and bash
    // and dash a `}`. A `{` is a group only before a blank, a newline or an operator, as bash reads it: before a
    // CR or a form feed it starts a word (`{\r,.env}` is a CR and `.env`, #6142).
    const groupEnd = ch === '{' ? /[ \t\n;&|)]/ : /[\s;&|)]/;
    if ((ch === '{' || ch === '}') && !hasWord && (i + 1 >= str.length || groupEnd.test(str[i + 1]))) {
      if (expectTag && heredocTagsAsWords && heredocBraceTags) {
        braceTagRead = true;
      } else if (expectTag || (ch === '}' && groupDepth > 0) || braceStartsGroup()) {
        if (ch === '{') groupDepth++;
        else if (groupDepth > 0) groupDepth--;
        // Where a heredoc tag is due the earlier reading keeps the brace a group (`: <<} E` read as `}` closing), so nothing denied before is allowed.
        sep(ch);
        i++;
        continue;
      }
      // else: a brace among a command's arguments is an ordinary word (#6438), read below like any other.
    }

    if (ch === '{') {
      braceOpen = true;
      braceDepth++;
    } else if (ch === '}' && braceDepth > 0) {
      braceDepth--;
    } else if (braceOpen && (ch === ',' || ch === '.')) {
      braceSplit = true;
    }
    // bash's token_is_ident reads the RAW word: a name spelled through a quote,
    // a backslash or a substitution (`\a[`, `$(x)a[`) takes no subscript.
    if (ch === '[' && furtherReading && atCommandStart && !redirectTarget && further.subscriptsOpen
        && quoted === 'none' && isRawNameBefore(str, i, buf.length)) {
      if (!subscriptJoins) {
        joinCandidate = true;
      } else {
        further.close = subscriptClose(str, i);
        if (further.close === -1) {
          further.subscriptsOpen = false;
        } else {
          buf += str.slice(i, further.close + 1);
          i = further.close + 1;
          continue;
        }
      }
    }

    hasWord = true;
    // `buf`, not `hasWord`: an empty quote before it (`''*`) leaves the glob leading.
    if (buf.length === 0) leadUnquoted = true;
    if (ch === '*' || ch === '?' || ch === '[') globUnquoted = true;
    else if (ch === '{') braceUnquoted = true;
    buf += ch;
    i++;
  }
  wordEnd = str.length;
  flush();
  return { tokens, nested, unreadable };
}

// #6116: the index closing the `((` or `$[` opening at `i`, else 0. An unclosed one, or a `((` closed by `) )`,
// is not arithmetic: `<<` there stays a heredoc. zshMathEnd matches the brackets of `$[` for every shell.
function arithmeticEnd(str, i, dparen) {
  const j = afterContinuations(str, i + 1); // bash joins `\<newline>` inside an opener or closer
  const was = asBefore;
  if (str[i] === '$' && str[j] === '[') try { asBefore = false; return Math.max(zshMathEnd(str, j, 'zsh'), 0); } finally { asBefore = was; }
  if (str[i] !== '(' || str[j] !== '(') return 0;
  const close = dparenCloseFor(str, j + 1, dparen);
  return str[afterContinuations(str, close + 1)] === ')' ? close : 0;
}

// #6132: the shell expands the text of `((…))` and `$[…]` as it does "…", so a `'` there hides no `$( )` or backtick, where
// tokenize, which reads it as words, skips a quoted one. Collects them from the arithmetic opening at `i`, over the span bash
// gives it. bash ends `$[` at its own `]` even when a `${` inside is still open, where tokenize reads that `${` on: the text
// after the `]` is then queued as well, once a call. An unclosed `$[` ends bash's parse, so none is looked for after one.
// A `$` before the `$[` does not matter: after an escaped one or `$$` bash opens it, and zsh after any run.
function collectArithmetic(str, i, nested, further) {
  const open = afterContinuations(str, i + 1);
  if (str[i] === '(') {
    if (str[open] !== '(' || i < further.arithmeticTo) return; // the span around it was collected whole
    if (further.lastQuote === null) further.lastQuote = str.lastIndexOf("'");
    if (further.lastQuote < i) return; // no `'` for the span to hold, so no walk
    const close = arithmeticEnd(str, i, further);
    if (close <= 0) return;
    further.arithmeticTo = close;
    collectQuotedSubstitutions(str.slice(open + 1, close), nested);
    return;
  }
  if (str[open] !== '[' || !further.bracketsOpen) return;
  const close = subscriptClose(str, open, true);
  chargeReader((close === -1 ? str.length : close) - i);
  if (close === -1) {
    further.bracketsOpen = false;
    return;
  }
  const inner = str.slice(open + 1, close);
  collectQuotedSubstitutions(inner, nested);
  if (!further.restQueued && inner.lastIndexOf('${') > inner.lastIndexOf('}')) {
    further.restQueued = true;
    nested.push(str.slice(close + 1));
  }
}

// The substitutions of arithmetic text that holds a `'`; without one tokenize finds them itself.
function collectQuotedSubstitutions(text, nested) {
  if (!text.includes("'")) return;
  chargeReader(text.length);
  collectSubstitutions(text, nested, 'bash');
}

// #6132: inside "…" dash takes the character after the name (`${x"…` or `${x:"…`) as an operator, a `"` included, and goes on to the `}`,
// so `"${x"+}"` is one word. The expansion fails, but only in its own subshell: `echo "${x"+}"|cat .env` runs the read. Every
// other shell refuses the text. Queues what follows that `}`, still inside the "…", once a call.
const DASH_QUOTE_OPERATOR_RE = /\$\{(?:[A-Za-z_]\w*|\d+|[@*#?$!-])?:?"/y;
function queueDashRest(str, i, nested, further) {
  DASH_QUOTE_OPERATOR_RE.lastIndex = i;
  if (further.dashQueued || !DASH_QUOTE_OPERATOR_RE.test(str)) return;
  further.dashQueued = true;
  const start = DASH_QUOTE_OPERATOR_RE.lastIndex;
  if (!str.includes('}', start)) return; // the reader below recurses once per `"${`: a long run with no `}` spends the budget
  const close = ansiCBraceClose(str, start, 'dash', null, true);
  if (close !== -1) nested.push(`"${str.slice(close + 1)}`);
}

// Whether a word is a named fd to bash: `{name}`, or `{name[sub]}` with a
// non-empty subscript whose `]` is the last one (valid_array_reference), so
// `{a[]}`, `{a[0]]}`, `{a[0][1]}` and `{a[[0]}` are words.
function isNamedFd(word) {
  const m = /^\{([A-Za-z_][A-Za-z0-9_]*)(\[[\s\S]*\])?\}$/.exec(word);
  if (!m) return false;
  if (!m[2]) return true;
  const sub = m[2];
  if (sub.length < 3) return false;
  let depth = 0;
  for (let k = 0; k < sub.length; k++) {
    if (sub[k] === '[') depth++;
    else if (sub[k] === ']' && --depth === 0) return k === sub.length - 1;
  }
  return false;
}

// What ends a raw word to bash: a blank (space or tab), a newline, or one of
// `;&|(<>`. Not every `\s`: a carriage return is part of a word to bash, so in
// `env -u\r{fd}>f` the word is `-u\r{fd}` and there is no named fd.
const RAW_WORD_BREAK_RE = /[ \t\n;&|(<>]/;

// Whether `name` is the whole raw word in front of `i`: the same characters,
// with any backslash-newline (removed before bash reads a word; the backslash
// itself unescaped) skipped, and starting the word (at the start, or after a
// RAW_WORD_BREAK_RE character).
function isRawWordBefore(str, i, name) {
  let k = i;
  let n = name.length;
  const continuation = () => continuationBefore(str, k);
  while (n > 0) {
    if (continuation()) { k -= 2; continue; }
    if (k < 1 || str[k - 1] !== name[n - 1]) return false;
    k--;
    n--;
  }
  while (continuation()) k -= 2;
  return k === 0 || RAW_WORD_BREAK_RE.test(str[k - 1]);
}

// Whether a backslash-newline whose backslash is itself unescaped ends at `k`.
function continuationBefore(str, k) {
  if (k < 2 || str[k - 1] !== '\n') return false;
  let j = k - 2;
  while (j >= 0 && str[j] === '\\') j--;
  return (k - 2 - j) % 2 === 1;
}

// Whether the raw word in front of `i` is a shell name `len` characters long,
// any backslash-newline skipped: bash's token_is_ident reads the raw word, so
// a name spelled through a quote, a backslash or a substitution is none. The
// scan goes back over name characters only, so a run of `[` costs one each.
function isRawNameBefore(str, i, len) {
  let k = i;
  let n = 0;
  let first = '';
  for (;;) {
    if (continuationBefore(str, k)) { k -= 2; continue; }
    if (k < 1 || !/[A-Za-z0-9_]/.test(str[k - 1])) break;
    if (++n > len) return false;
    first = str[--k];
  }
  return n === len && n > 0 && !/[0-9]/.test(first)
    && (k === 0 || RAW_WORD_BREAK_RE.test(str[k - 1]));
}

// Index of the `)` closing the paren opened just before `i`, as bash's
// parse_matched_pair reads a `((` body (parse_dparen): quotes hide a paren, `$'…'`
// and backquotes honour a backslash, and no heredoc body is skipped; str.length
// when none does. It records in `dparen.closes`, keyed by the index after each
// nested `(`, the close of every paren it passes, so a command's `((` cost one scan.
// A scan that meets an unclosed quote walks to the end and records nothing, so each
// later `((` walks again (a run of `((x "${"(`: 139 s at 990 KB). So each scan
// charges its distance to the further reading's reader budget (chargeReader), and
// a command that spends it is denied as `command-too-complex` (findSecretRead).
// The further reading's scanners (dparenClose, subscriptClose) can reach this
// inside a `${…}` the plain tokenizer skips, and it recurses once per `"$(`, so a
// long run overflows the stack in that reading alone. The RangeError is not caught
// here: either guess at an unknown close can change how the rest of the line
// reads, so the line is denied as unfinished instead.

// The tokenizer's further-reading lookup, kept out of tokenize so its stack
// frame stays small (see curlOperandOpensSecret).
function dparenCloseFor(str, i, dparen) {
  let close = dparen.closes.get(i);
  if (close === undefined) close = dparenClose(str, i, dparen);
  return close;
}

function dparenClose(str, i, dparen) {
  const start = i;
  const opens = [];
  let close = str.length;
  while (i < str.length) {
    const c = str[i];
    if (c === '\\') { i += 2; continue; }
    let end = -2;
    if (c === "'") end = str.indexOf("'", i + 1);
    else if (c === '$') {
      const o = dollarOpenerAt(str, i);
      if (str[o] === "'") end = ansiCQuoteClose(str, o + 1);
    } else if (c === '"') end = doubleQuoteClose(str, i + 1);
    else if (c === '`') end = backquoteClose(str, i + 1);
    if (end !== -2) {
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    if (c === '(') {
      opens.push(i + 1);
    } else if (c === ')') {
      if (opens.length === 0) { close = i; break; }
      dparen.closes.set(opens.pop(), i);
    }
    i++;
  }
  chargeReader(close - start);
  for (const o of opens) dparen.closes.set(o, str.length);
  return close;
}

// Index of the backquote closing a backquote span whose body starts at `k`,
// or -1: a backslash escapes the next character, a backquote included.
function backquoteClose(str, k) {
  for (; k < str.length; k++) {
    if (str[k] === '\\') k++;
    else if (str[k] === '`') return k;
  }
  return -1;
}

// The index of the `(`, `{` or `'` after the `$` at str[i] that dparenClose, subscriptClose and quotedSpanClose take
// as opening a span, or -1. bash deletes a `\<newline>` before it reads a token, so `$\<newline>(` is read as `$(` is.
// `$$` is the PID, so a `'` after an even run of `$` is a plain quote (dollarRun); read as written, a `\$` is a literal
// `$` and is no part of the run, so `\$$'…'` is a `$` and an ANSI-C quote. Under dollarRunsBlind each `$` before it is
// in the run, and no `(` or `{` opens after an even run.
function dollarOpenerAt(str, i) {
  const j = afterContinuations(str, i + 1);
  const opener = str[j];
  if (opener !== '(' && opener !== '{' && opener !== "'") return -1;
  let odd = true;
  for (let k = i; ;) {
    if (continuationBefore(str, k)) {
      k -= 2;
    } else if (str[k - 1] === '$') {
      if (escapedAt(str, k - 1)) {
        dollarRunChoiceSeen = true;
        if (!dollarRunsBlind) break;
      }
      odd = !odd;
      k--;
    } else {
      break;
    }
  }
  if (opener === "'") return odd ? j : -1;
  if (odd) return j;
  dollarRunChoiceSeen = true;
  return dollarRunsBlind ? -1 : j;
}

// Whether a backslash escapes str[k]: an odd count of backslashes stands right before it.
function escapedAt(str, k) {
  let j = k - 1;
  while (j >= 0 && str[j] === '\\') j--;
  return (k - 1 - j) % 2 === 1;
}

// Index of the `'` closing an ANSI-C quote `$'…'` whose body starts at `k`, or
// -1: a backslash escapes the next character, `\'` included.
function ansiCQuoteClose(str, k) {
  for (; k < str.length; k++) {
    if (str[k] === '\\') k++;
    else if (str[k] === "'") return k;
  }
  return -1;
}

// Index of the `]` that closes the subscript bash reads from the `[` at `i`
// (`a[x y]=1 cmd` is one word to bash), or -1 when none does, which bash
// reports as an unexpected end of input. Quotes (`$'…'` included), a
// backslash, `$(…)`, `${…}` and backquotes hide a `]`; a nested `[` takes its own.
// For a `$[…]` (`inArithmetic`) a `${` hides nothing: bash ends it at its own `]` (#6132).
function subscriptClose(str, i, inArithmetic) {
  let depth = 0;
  for (let k = i; k < str.length; k++) {
    const c = str[k];
    const o = c === '$' ? dollarOpenerAt(str, k) : -1;
    if (c === '\\') {
      k++;
    } else if (str[o] === "'") {
      k = ansiCQuoteClose(str, o + 1);
      if (k === -1) return -1;
    } else if (c === "'") {
      k = str.indexOf(c, k + 1);
      if (k === -1) return -1;
    } else if (c === '`') {
      k = backquoteClose(str, k + 1);
      if (k === -1) return -1;
    } else if (c === '"') {
      k = doubleQuoteClose(str, k + 1);
      if (k === -1) return -1;
    } else if (str[o] === '(') {
      k = findParenClose(str, o + 1);
      if (k >= str.length) return -1;
    } else if (str[o] === '{' && !inArithmetic) {
      k = braceClose(str, o + 1);
      if (k === -1) return -1;
    } else if (c === '[') {
      depth++;
    } else if (c === ']' && --depth === 0) {
      return k;
    }
  }
  return -1;
}

// Index of the `}` closing a `${` opened just before `k`, or -1. Quotes, a
// backslash and `$(…)` hide a `}`; a nested `${` takes its own.
function braceClose(str, k) {
  return quotedSpanClose(str, k, '}');
}

// Index of the `"` closing a double-quoted span that starts at `k`, or -1.
// `$(…)`, `${…}` and backquotes hide a `"`.
function doubleQuoteClose(str, k) {
  return quotedSpanClose(str, k, '"');
}

// The one loop behind braceClose and doubleQuoteClose: `open` holds the spans
// still open, innermost last, each as the character that closes it. Inside
// `"…"` a `'` is literal; inside `${…}` it quotes, and a `"` opens a span of
// its own. An explicit stack, so a long run of `"${` costs no call depth.
function quotedSpanClose(str, k, first) {
  const open = [first];
  while (k < str.length) {
    const c = str[k];
    const o = c === '$' ? dollarOpenerAt(str, k) : -1;
    const inBrace = open[open.length - 1] === '}';
    if (c === open[open.length - 1]) {
      open.pop();
      if (open.length === 0) return k;
      k++;
    } else if (c === '\\') {
      k += 2;
    } else if (str[o] === '(') {
      k = findParenClose(str, o + 1);
      if (k >= str.length) return -1;
      k++;
    } else if (str[o] === '{') {
      open.push('}');
      k = o + 1;
    } else if (c === '`') {
      k = backquoteClose(str, k + 1);
      if (k === -1) return -1;
      k++;
    } else if (inBrace && str[o] === "'") {
      k = ansiCQuoteClose(str, o + 1);
      if (k === -1) return -1;
      k++;
    } else if (inBrace && c === "'") {
      k = str.indexOf(c, k + 1);
      if (k === -1) return -1;
      k++;
    } else if (inBrace && c === '"') {
      open.push('"');
      k++;
    } else {
      k++;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Bash command scan — pass 2: per-segment evaluation
// ---------------------------------------------------------------------------

// Option characters of a bundled short cluster (`-2nif`).
const CLUSTER_FLAG_CHAR_RE = /[A-Za-z0-9]/;

// True when an operand word names a secret file. `@file` (curl -d) and
// `--flag=value` are stripped to the value. In a single-dash word
// (`/^-[^-]./`, so `-2if.env` counts too) the value of a bundled cluster
// starts right after its run of option characters (#5046): `-if.env` holds
// `.env`, `-nf=.env` holds `.env` after the `=`. That value is checked as
// well as the historical two-character strip, so the verdict is never looser
// than base and costs a fixed number of `namesSecret` calls (at most three,
// whatever the word's length). The option run also swallows a value's leading
// letters and digits, so `-fapp.env` is denied although `cat app.env` is not:
// a fail-safe false positive, pinned in tests.
function operandNamesSecret(text) {
  return operandSecretMatch(text) !== null;
}

// The text that names the secret: the word itself, or the variant or field of it that does (#6132), so the denial names
// `.env` and not the whole word. null when nothing does.
function namesSecretVariant(text) {
  return namesSecretOperand(text) || paramVariantsMatch(text, namesSecretOperand) !== null;
}

function operandSecretMatch(text) {
  if (operandWordNamesSecret(text)) return text;
  return paramVariantsMatch(text, operandWordNamesSecret);
}

// A script text a shell runs (`eval`, `-c`, a process substitution, a heredoc or here-string fed to a shell) scanned as
// written and with each `${…}` default expanded, so `eval ${x:-cat .env}` reads what `eval cat .env` does. Fails closed past
// the bounds, like the operand check.
function findSecretReadWithDefaults(text, depth, ctx) {
  const direct = findSecretRead(text, depth, ctx);
  if (direct || !text.includes('${')) return direct;
  return findSecretReadInVariants(text, depth, ctx);
}

// The scan of each variant of `text` (paramVariants), expanded again until none holds a default; null when none reads.
function findSecretReadInVariants(text, depth, ctx) {
  if (!text.includes('${')) return null;
  if (text.length > MAX_PARAM_TEXT) {
    if (!holdsParamDefault(text)) return null;
    throw SCAN_BUDGET_SPENT;
  }
  let layer = [text];
  for (let level = 0; level < MAX_PARAM_LEVELS; level++) {
    const next = [];
    for (const word of layer) {
      const expanded = paramVariants(word, MAX_SCRIPT_VARIANTS, true, true);
      if (expanded.overflow) return secretRead(text);
      if (expanded.tooMany) throw SCAN_BUDGET_SPENT;
      for (const variant of expanded.variants) {
        const hit = findSecretRead(variant, depth, ctx);
        if (hit) return hit;
        if (variant.includes('${')) next.push(variant);
      }
    }
    if (next.length === 0) return null;
    if (next.length > MAX_SCRIPT_VARIANTS) return secretRead(text);
    layer = next;
  }
  return secretRead(text);
}

// `text` with every balanced `${…}` removed: whitespace left in it means the word is a script or a quoted sentence, whose
// own spaces are not field separators.
// `text` split on whitespace that is not inside a `${…}` (a subscript or default may hold spaces).
function splitOutsideParams(text) {
  const fields = [];
  let current = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '$' && text[i + 1] === '{') {
      const close = paramCloseIndex(text, i + 2);
      const end = close === -1 ? text.length - 1 : close;
      current += text.slice(i, end + 1);
      i = end + 1;
    } else if (/\s/.test(text[i])) {
      if (current !== '') fields.push(current);
      current = '';
      i++;
    } else current += text[i++];
  }
  if (current !== '') fields.push(current);
  return fields;
}

function textOutsideParams(text) {
  let out = '';
  let pos = 0;
  for (;;) {
    const open = text.indexOf('${', pos);
    if (open === -1) return out + text.slice(pos);
    out += text.slice(pos, open);
    const close = paramCloseIndex(text, open + 2);
    if (close === -1) return out;
    pos = close + 1;
  }
}

// #6650: the literals the command being scanned assigns to each name. Order is ignored, so each stays a candidate, also after a reassignment or `unset`.
let assignedLiterals = new Map();
const ASSIGNING_BUILTINS = new Set(['export', 'declare', 'local', 'readonly']);
const ASSIGNED_REF_RE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
const BARE_NAME_RE = /^[A-Za-z_]\w*$/;
const ASSIGNED_LITERAL_RE = /^([A-Za-z_]\w*)=([^$`]+)$/;
const NO_PATTERNS = new Set();

// `inherited` plus the literals of each segment made only of assignment words (so not `x=.env cat $x`).
// It reads the words segmentHeads found and copies none: a command can hold a segment every few characters.
function withAssignedLiterals(inherited, heads) {
  let literals = inherited; // copied, and the copy charged to the scan budget, only when this text assigns
  for (let s = 0; s < heads.length; s++) {
    if (heads[s] === null) continue;
    const { words } = heads[s];
    let k = 0;
    while (k < words.length && RESERVED_BEFORE_COMMAND.has(words[k].text)) k++;
    const declares = k < words.length && ASSIGNING_BUILTINS.has(words[k].text);
    if (declares) do k++; while (k < words.length && words[k].text.startsWith('-'));
    // `export y x=.env`: a bare name declares without assigning, and the other words still assign.
    let j = k;
    while (j < words.length && (ASSIGNMENT_PREFIX_RE.test(words[j].text) || (declares && BARE_NAME_RE.test(words[j].text)))) j++;
    if (j < words.length) continue;
    for (j = k; j < words.length; j++) {
      const w = words[j];
      const m = ASSIGNED_LITERAL_RE.exec(w.text);
      if (m === null || w.substituted) continue;
      if (literals === inherited) {
        chargeScan([...inherited.values()].reduce((n, values) => n + values.size, 0));
        literals = new Map([...inherited].map(([name, values]) => [name, new Set(values)]));
      }
      if (!literals.has(m[1])) literals.set(m[1], new Set());
      literals.get(m[1]).add(m[2]);
    }
  }
  return literals;
}

// How the word being judged holds its references: `split` into fields, kept `whole` (quoted), or `none` of them expand.
let assignedRefs = 'split';
const wordRefs = (w) => (w.dollarBare !== false ? 'split' : w.dollarDq ? 'whole' : 'none');
const ASSIGNED_PIECE_RE = /(\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*))/;
const assignedSummaries = new WeakMap();

// What valuesMayShift needs from a value set, found once: every word asks, so reading the values each time was
// quadratic. A set is never added to after withAssignedLiterals returns it (that copies first), so it stays true.
const shiftSummaries = new WeakMap();

// Whether a value of a name in `w` could make it an option or, unquoted, more than one word (a blank, or a glob
// character): not a search pattern then.
function valuesMayShift(w) {
  if (assignedLiterals.size === 0 || !w.text.includes('$')) return false;
  return [...w.text.matchAll(ASSIGNED_REF_RE)].some((m) => {
    const values = assignedLiterals.get(m[1] || m[2]);
    if (values === undefined) return false;
    let summary = shiftSummaries.get(values);
    if (summary === undefined) {
      const all = [...values];
      chargeScan(all.reduce((n, v) => n + v.length + 1, 0));
      summary = { option: all.some((v) => v.startsWith('-')), words: all.some((v) => /[\s*?[]/.test(v)) };
      shiftSummaries.set(values, summary);
    }
    return summary.option || (w.dollarBare !== false && summary.words);
  });
}

// Whether `.env` or `.secrets` can be spelled from `text` and the values of its names (quotes and `\` left out, a `{`
// counted as able to). A word that cannot is not enumerated, so the bounds fail closed only on one that can.
function maySpellSecret(text) {
  const lit = (s) => BRACE_SUMMARY.lit(s.includes('{') ? BRACE_SECRET_NAMES[0] : s.replace(/[\\"']/g, ''));
  const parts = text.split(ASSIGNED_PIECE_RE).map((piece, i) => {
    if (i % 2 === 0) return lit(piece);
    const values = assignedLiterals.get(piece.replace(/[${}]/g, ''));
    if (values === undefined) return lit('$');
    if (!assignedSummaries.has(values)) assignedSummaries.set(values, BRACE_SUMMARY.any([lit('$'), ...[...values].map(lit)]));
    return assignedSummaries.get(values);
  });
  return ((parts.reduce(BRACE_SUMMARY.join).ends[0] >> BRACE_MATCH) & 1) === 1;
}

// The first reading of `text`, with each assigned `$name`/`${name}` as one of its literals (or as written, when it has
// several), that names a secret by `check`. Past the candidate bounds the word fails closed.
function assignedMatch(text, check) {
  if (assignedRefs === 'none' || assignedLiterals.size === 0 || !text.includes('$')) return null;
  const names = [...new Set([...text.matchAll(ASSIGNED_REF_RE)].map((m) => m[1] || m[2]))].filter((n) => assignedLiterals.has(n));
  if (names.length === 0 || !maySpellSecret(text)) return null;
  let variants = [text];
  for (const name of names) {
    const values = assignedLiterals.get(name);
    // A name assigned one value takes it: no second candidate as written, so such names never multiply.
    if (values.size > 1 && variants.length * (values.size + 1) > MAX_PARAM_VARIANTS) return text;
    const next = values.size > 1 ? [...variants] : [];
    let chars = 0;
    for (const variant of variants) {
      const refs = [...variant.matchAll(ASSIGNED_REF_RE)].filter((m) => (m[1] || m[2]) === name).length;
      for (const value of values) {
        chars += variant.length + refs * value.length;
        if (chars > MAX_PARAM_VARIANT_CHARS) return text;
        next.push(variant.replace(ASSIGNED_REF_RE, (ref, braced, bare) => ((braced || bare) === name ? value : ref)));
      }
    }
    chargeScan(chars);
    variants = next;
  }
  // An unquoted value holding a blank is several words, never the one word: only its fields are judged.
  const split = assignedRefs === 'split' && !/\s/.test(text);
  for (const variant of variants) {
    if (variant === text) continue;
    const fields = split ? variant.split(/\s+/) : [variant];
    const found = fields.find((field) => field !== '' && check(field, assignedRefs === 'whole'));
    if (found !== undefined) return found;
  }
  return null;
}

// The first variant of a word holding `${…}` (paramVariants) that names a secret by `check`, or one of its fields.
// A default can hold another expansion (`${x:-${y:-.env}}`): the variants are expanded again until none holds one. Past
// a bound, or for an expansion that never balances, the word cannot be read exhaustively and fails closed: the name can be
// assembled from decoded or split defaults, so what the raw word spells proves nothing. The length bound (#6748) holds only
// for a word with a default operator in it: one with only operator-free expansions has no variant to read, and a word past
// the bound that does is a scan the command's budget cannot cover (`command-too-complex`), not a read of a named secret.
function paramVariantsMatch(text, check) {
  const assigned = assignedMatch(text, check);
  if (assigned !== null) return assigned;
  if (!text.includes('${')) return null;
  if (text.length > MAX_PARAM_TEXT) {
    if (!holdsParamDefault(text)) return null;
    throw SCAN_BUDGET_SPENT;
  }
  // An unquoted expansion's value is split into fields (bash, dash), each its own operand, but only in a word that has no
  // whitespace of its own: `cat ${x:-a .env}` splits, `bash -c 'echo ${P:-3}; [ -f .env ]'` is a script.
  const splitFields = !/\s/.test(textOutsideParams(text));
  let layer = [text];
  for (let level = 0; level < MAX_PARAM_LEVELS; level++) {
    const next = [];
    for (const word of layer) {
      const expanded = paramVariants(word, MAX_PARAM_VARIANTS, !splitFields);
      if (expanded.overflow) return text;
      for (const variant of expanded.variants) {
        if (check(variant)) return variant;
        if (splitFields && /\s/.test(variant)) {
          const piece = variant.split(/\s+/).find((field) => field !== '' && check(field));
          if (piece !== undefined) return piece;
        }
        if (variant.includes('${')) next.push(variant);
      }
    }
    if (next.length === 0) return null;
    if (next.length > MAX_PARAM_VARIANTS) return text;
    layer = next;
  }
  return text;
}

// #6132: the words a word holding `${name<op>WORD}` or an empty `${}` can expand to. The shell takes WORD when the
// variable is unset (`-`, `:-`, `=`, `:=`, `?`, `:?`) or set (`+`, `:+`), and nothing in the other case, so each such
// expansion is replaced by its quote-removed WORD, and by nothing; an empty `${}` by nothing (zsh reads it so). The guard
// cannot know the variable, so every combination is a candidate (at most MAX_PARAM_VARIANTS): `cat ${x:-$'.env'}`,
// `cat ${x-$'.e\x6ev'}`, `cat ${x:+a}.env` and `cat .env${}` all name `.env`. Any other `${…}` form is left as it is.
const MAX_PARAM_VARIANTS = 4096;
const MAX_SCRIPT_VARIANTS = 256; // a script text is scanned in full once per variant (paramVariants chooses inert defaults of different lines together, #6748)
const MAX_PARAM_LEVELS = 32;
// Bounds on the work a word can cost: its length, and the characters its variants add up to (the product of many nested
// groups grows fast); past either the word fails closed.
const MAX_PARAM_TEXT = 262144;
const MAX_PARAM_VARIANT_CHARS = 2000000;
// The name before the operator: a variable (also indirect `!name`, subscripted), a positional or special parameter, and in
// zsh an empty name, `(flags)name` or a nested `${…}`.
// Where the operator of a `${…}`'s inner text ends (the index after `-`, `:-`, `+`, `:+`, `=` or `:=`), or -1 when it has
// none: after optional zsh prefix flags (`=`, `~`, `^`, `+`), a `(flags)` group, a name that is any number of nested `${…}`
// then a variable (also `!name`), a positional or special parameter, or nothing (zsh), and an optional quote-aware
// `[subscript]`.
function paramOperatorEnd(inner) {
  let i = 0;
  while (i < inner.length && '=~^+'.includes(inner[i])) i++;
  if (inner[i] === '(') {
    let depth = 0;
    let j = i;
    for (; j < inner.length; j++) {
      if (inner[j] === '\\') { j++; continue; }
      if (inner[j] === '(') depth++;
      else if (inner[j] === ')' && --depth === 0) break;
    }
    if (j >= inner.length) return -1;
    i = j + 1;
  }
  for (;;) {
    if (inner.startsWith('${', i)) {
      const close = paramCloseIndex(inner, i + 2);
      if (close === -1) return -1;
      i = close + 1;
    } else break;
  }
  if (inner[i] === '!') i++;
  const name = /[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*!?#$-]/y;
  name.lastIndex = i;
  const m = name.exec(inner);
  if (m) i += m[0].length;
  if (inner[i] === '[') {
    let depth = 0;
    let j = i;
    for (; j < inner.length; j++) {
      const ch = inner[j];
      if (ch === '\\') { j++; continue; }
      if (ch === "'" || ch === '"') {
        const k = inner.indexOf(ch, j + 1);
        if (k === -1) return -1;
        j = k;
        continue;
      }
      if (ch === '[') depth++;
      else if (ch === ']' && --depth === 0) break;
    }
    if (j >= inner.length) return -1;
    i = j + 1;
  }
  if (inner[i] === ':') i++;
  return '-+='.includes(inner[i]) && i < inner.length ? i + 1 : -1;
}

// The index of the `}` closing the `${` whose text starts at `i`, or -1: quotes, `$'…'` spans and nested `${` are read.
function paramCloseIndex(str, i) {
  let depth = 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === "'") {
      const j = str.indexOf("'", i + 1);
      if (j === -1) return -1;
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < str.length && str[i] !== '"') i += str[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (ch === '$' && str[i + 1] === "'") {
      const end = ansiCQuoteEnd(str, i + 1);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '$' && str[i + 1] === '{') { depth++; i += 2; continue; }
    if (ch === '}' && --depth === 0) return i;
    i++;
  }
  return -1;
}

// WORD with its quotes and backslashes removed as the shell removes them, or null for a `$'…'` span with no value.
function unquoteParamWord(word) {
  let out = '';
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === '\\') {
      if (word[i + 1] === '\n') { i++; continue; } // a line continuation: the shell removes both
      if (i + 1 < word.length) out += word[++i];
      continue;
    }
    if (ch === "'") {
      const j = word.indexOf("'", i + 1);
      out += word.slice(i + 1, j === -1 ? word.length : j);
      i = j === -1 ? word.length : j;
      continue;
    }
    if (ch === '"' || (ch === '$' && word[i + 1] === '"')) {
      let j = ch === '"' ? i + 1 : i + 2;
      while (j < word.length && word[j] !== '"') {
        if (word[j] === '\\' && j + 1 < word.length) {
          const next = word[j + 1];
          if (next === '\n') { j += 2; continue; } // a line continuation
          if ('"\\$`'.includes(next)) { out += next; j += 2; continue; }
        }
        out += word[j++];
      }
      i = j;
      continue;
    }
    if (ch === '$' && word[i + 1] === "'") {
      const end = ansiCQuoteEnd(word, i + 1);
      const decoded = decodeAnsiC(word.slice(i + 2, end === -1 ? word.length : end), 'bash');
      if (decoded === null) return null;
      out += decoded;
      i = end === -1 ? word.length : end;
      continue;
    }
    out += ch;
  }
  return out;
}

// #6748: whether `text` holds an expansion paramVariants replaces (a default operator, or an empty `${}`). The one linear
// walk of paramVariants's first loop, without the choices, so the length bound can leave text with only operator-free
// expansions alone. An expansion that never balances counts when an operator follows it, as paramVariants fails it closed.
function holdsParamDefault(text) {
  let pos = 0;
  for (;;) {
    const open = text.indexOf('${', pos);
    if (open === -1) return false;
    const close = paramCloseIndex(text, open + 2);
    if (close === -1) return paramOperatorEnd(text.slice(open + 2)) !== -1;
    const inner = text.slice(open + 2, close);
    if (inner === '' || paramOperatorEnd(inner) !== -1) return true;
    pos = close + 1;
  }
}

// A default of letters, digits, spaces and . , : = + @ % / ~ * ? ! - only: no quote, backslash, `$`, backtick, bracket, brace,
// parenthesis, `;`, `&`, `|`, `#`, redirection or newline, so choosing it adds operands to its own line and leaves every
// quote, heredoc, substitution and group the script opens as it was. A default that is a heredoc terminator or a
// compound-command word still only adds an operand to its own line: the scanner reads syntax, not execution, and the rows
// under "a read among the defaults is still denied" pin those shapes.
const INERT_DEFAULT_RE = /^[A-Za-z0-9 _.,:=+@%/~*?!\t-]+$/;

// The line breaks of `text` in [from, to) that end a line: one a backslash precedes joins the next line to its own.
function lineBreaksIn(text, from, to) {
  let count = 0;
  for (let at = text.indexOf('\n', from); at !== -1 && at < to; at = text.indexOf('\n', at + 1)) {
    if (text[at - 1] !== '\\') count++;
  }
  return count;
}

function paramVariants(text, cap = MAX_PARAM_VARIANTS, linear = false, byLine = false) {
  const parts = []; // a literal string, or the choices an expansion can take
  const lineOf = new Map(); // byLine: part index -> the line its expansion opens on
  let line = 0;
  let counted = 0;
  let pos = 0;
  let changed = false;
  for (;;) {
    const open = text.indexOf('${', pos);
    parts.push(text.slice(pos, open === -1 ? text.length : open));
    if (open === -1) break;
    if (byLine) {
      line += lineBreaksIn(text, counted, open);
      counted = open;
      lineOf.set(parts.length, line);
    }
    const close = paramCloseIndex(text, open + 2);
    if (close === -1) {
      // `${x:-"${y:-.env}}`: the quote skipper ran out of text; whatever follows an operator may still be read.
      if (paramOperatorEnd(text.slice(open + 2)) !== -1) return { variants: [], overflow: true };
      parts.push(text.slice(open));
      break;
    }
    const inner = text.slice(open + 2, close);
    const operatorEnd = paramOperatorEnd(inner);
    let choices;
    if (inner === '') choices = [''];
    else if (operatorEnd !== -1) {
      const value = unquoteParamWord(inner.slice(operatorEnd));
      choices = value === null || value === '' ? [''] : [value, ''];
    } else choices = [text.slice(open, close + 1)];
    if (choices.length !== 1 || choices[0] !== text.slice(open, close + 1)) changed = true;
    parts.push(choices);
    pos = close + 1;
  }
  if (!changed) return { variants: [], overflow: false };
  const groups = parts.filter((part) => Array.isArray(part) && part.length > 1).length;
  let tooBig = 2 ** Math.min(groups, 30) > cap;
  if (!tooBig) {
    let variants = [''];
    let chars = 0;
    for (const part of parts) {
      const choices = Array.isArray(part) ? part : [part];
      const next = [];
      for (const v of variants) {
        for (const c of choices) {
          next.push(v + c);
          chars += v.length + c.length;
        }
      }
      if (chars > MAX_PARAM_VARIANT_CHARS) { tooBig = true; break; }
      variants = next;
    }
    if (!tooBig) return { variants, overflow: false };
  }
  if (!linear) return { variants: [], overflow: true };
  // A script with many defaults: each expansion on its own with the others empty, all of them, and none. A name assembled
  // from several of them is then not seen (a gap; the operand check keeps the full product).
  const build = (take) => parts.map((part, index) => {
    if (!Array.isArray(part)) return part;
    return part.length > 1 && take(index) ? part[0] : (part.length > 1 ? '' : part[0]);
  }).join('');
  const indexes = parts.map((part, index) => (Array.isArray(part) && part.length > 1 ? index : -1)).filter((index) => index !== -1);
  // #6748: a script is scanned in full once per variant, so one variant per default made the work the number of defaults
  // times the script's length. Defaults whose value is inert (INERT_DEFAULT_RE) change only the line they stand on, so
  // those on different lines are chosen together: round r chooses the r-th inert default of every line. The work is then
  // the most inert defaults one line holds, times the script's length. Every other default keeps its own variant.
  const lone = [];
  const rounds = [];
  const roundOnLine = new Map(); // line -> the round its next inert default joins
  for (const index of indexes) {
    if (!byLine || !INERT_DEFAULT_RE.test(parts[index][0])) { lone.push(index); continue; }
    const seen = lineOf.get(index);
    const round = roundOnLine.get(seen) || 0;
    roundOnLine.set(seen, round + 1);
    if (rounds[round] === undefined) rounds[round] = new Set();
    rounds[round].add(index);
  }
  // Each variant is a whole script, and every scan of one charges its length to the command's budget, so more variants
  // than that budget covers can never all be read: the caller denies the command as too complex without building them.
  const count = 2 + lone.length + rounds.length;
  if (byLine && count * text.length > MAX_SCAN_CHARACTERS) return { variants: [], overflow: false, tooMany: true };
  const variants = [build(() => true), build(() => false), ...lone.map((chosen) => build((index) => index === chosen))];
  for (const chosen of rounds) variants.push(build((index) => chosen.has(index)));
  return { variants, overflow: false };
}

function operandWordNamesSecret(text) {
  let v = text;
  if (v.startsWith('@')) v = v.slice(1);
  if (v.startsWith('--')) {
    const eq = v.indexOf('=');
    if (eq !== -1) v = v.slice(eq + 1);
    return namesSecretOperand(v);
  }
  if (!/^-[^-]./.test(v)) return namesSecretOperand(v);
  if (namesSecretOperand(v.slice(2))) return true;
  let end = 1;
  while (end < v.length && CLUSTER_FLAG_CHAR_RE.test(v[end])) end++;
  if (end > 2 && namesSecretOperand(v.slice(end))) return true;
  return v[end] === '=' && namesSecretOperand(v.slice(end + 1));
}

const CURL_COMMANDS = new Set(['curl']);

// curl's two blank sets: ISSPACE, which its -F parser skips and trims before
// 8.13, and ISBLANK, from 8.13.
function isCurlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f';
}

function isCurlBlank(ch) {
  return ch === ' ' || ch === '\t';
}

// namesSecret judges only a name's last path segment (and the part of it after
// a `:`), so the segment is cut out here first: one pass, where lastSegment's
// trailing-separator regex backtracks on a long run of separators. A name it
// judges secret is kept in curlOpened, so a block reports the file curl opens
// rather than the option word that holds it (`.env`, not `-d@.env`). A word that
// is itself `@file` keeps the operand reading's report (`curl -d @.env`: `@.env`).
function curlNameIsSecret(name) {
  let end = name.length;
  while (end > 0 && (name[end - 1] === '/' || name[end - 1] === '\\')) end--;
  let seg = end;
  while (seg > 0 && name[seg - 1] !== '/' && name[seg - 1] !== '\\') seg--;
  const last = name.slice(seg, end);
  if (!last.includes('.') || !namesSecret(last)) return false;
  curlOpened = name;
  return true;
}

// The secret name the curl reading last found (curlNameIsSecret). Every curl
// reader returns as soon as curlNameIsSecret says yes, so right after a reader
// returns true this is the name that decided it.
let curlOpened = '';

// The grammars curl's -F parser (src/tool_formparse.c) has shipped. They open
// different files for some values, so a value is judged under each:
//   through 8.11  ISSPACE blanks; type= split by sscanf("%127[^/ ]/%127[^;, \n]")
//   8.12          ISSPACE blanks; type= ends at a MIME tspecial
//   from 8.13     ISBLANK blanks; type= ends at a MIME tspecial
// Through 8.20 a file list goes on after any character a part ends at; from
// 8.21 only after `,`, which opens a subset of what 8.13 opens.
const CURL_FORM_GRAMMARS = [
  { blank: isCurlSpace, sscanfType: true },
  { blank: isCurlSpace, sscanfType: false },
  { blank: isCurlBlank, sscanfType: false },
];
const CURL_TYPE_TSPECIALS = '()<>@,;:\\"[]?=\r\n ';

// For each index i of `text`, the index of the first quote at or after i that
// closes a quoted word, or -1. curl's get_param_word skips `\\` and `\"` pairs,
// so a quote closes a word when the run of backslashes before it is even. A
// scan always enters that run from its start, so where it began does not
// matter, and one pass serves every word: no quote is scanned for twice.
function curlQuoteClosers(text) {
  const n = text.length;
  const next = new Int32Array(n + 1);
  next[n] = -1;
  let run = 0;
  const closes = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (text[i] === '"' && run % 2 === 0) closes[i] = 1;
    run = text[i] === '\\' ? run + 1 : 0;
  }
  for (let i = n - 1; i >= 0; i--) next[i] = closes[i] ? i : next[i + 1];
  return next;
}

// Whether curl's -F parser, under grammar `g`, opens a secret file for the
// value `text` (formparse, get_param_part and get_param_word, ported): a file
// of an `@` list, a `<` file, or a `headers=@` / `headers=<` file. Each
// character is read a bounded number of times.
function curlFormOpensSecret(text, g, closers) {
  const n = text.length;
  const at = (k) => (k < n ? text[k] : '');
  // get_param_word: [value, index it stops at, quoted]. A word starting with
  // `"` that a later quote closes is quoted (its trailing data, up to `;` or
  // the end character, is skipped); otherwise it runs to `;` or the end
  // character, quote and all.
  function word(p, endchar) {
    if (text[p] === '"' && closers && closers[p + 1] !== -1) {
      const close = closers[p + 1];
      let k = close + 1;
      while (k < n && text[k] !== ';' && text[k] !== endchar) k++;
      return [text.slice(p + 1, close).replace(/\\([\\"])/g, '$1'), k, true];
    }
    let k = p;
    while (k < n && text[k] !== ';' && text[k] !== endchar) k++;
    return [text.slice(p, k), k, false];
  }
  // An unquoted word loses its trailing blanks.
  function value(w) {
    if (w[2]) return w[0];
    let e = w[0].length;
    while (e > 0 && g.blank(w[0][e - 1])) e--;
    return w[0].slice(0, e);
  }
  function skipBlanks(p) {
    while (p < n && g.blank(text[p])) p++;
    return p;
  }
  function hasPrefix(p, s) {
    return text.slice(p, p + s.length).toLowerCase() === s;
  }
  // get_param_part: the part's data word, then its `;` parameters. Returns
  // { data, sep, end }, { hit } when a headers file is a secret, or { failed }
  // when curl refuses the part (no file of it is opened).
  function part(p, endchar) {
    const d = word(skipBlanks(p), endchar);
    const data = value(d);
    p = d[1];
    let sep = at(p);
    let inType = false;
    while (sep === ';') {
      p = skipBlanks(p + 1);
      if (!inType && hasPrefix(p, 'type=')) {
        p = skipBlanks(p + 5);
        if (g.sscanfType) {
          const major = p;
          while (p < n && p - major < 127 && text[p] !== '/' && text[p] !== ' ') p++;
          if (p === major || text[p] !== '/') return { failed: true };
          // The minor's 127-character cut moves nothing: curl goes on from it
          // to the same `;` or end character, which the minor's own stop set
          // holds, so only an empty minor differs.
          p++;
          if (p === n || ';, \n'.includes(text[p])) return { failed: true };
          while (p < n && text[p] !== ';' && text[p] !== endchar) p++;
        } else {
          while (p < n && !CURL_TYPE_TSPECIALS.includes(text[p])) p++;
        }
        inType = true;
      } else if (hasPrefix(p, 'filename=') || hasPrefix(p, 'encoder=')) {
        inType = false;
        p = word(skipBlanks(p + (text[p] === 'f' || text[p] === 'F' ? 9 : 8)), endchar)[1];
      } else if (hasPrefix(p, 'headers=')) {
        inType = false;
        p += 8;
        if (text[p] === '@' || text[p] === '<') {
          const w = word(skipBlanks(p + 1), endchar);
          if (curlNameIsSecret(value(w))) return { hit: true };
          p = w[1];
        } else {
          p = word(skipBlanks(p), endchar)[1];
        }
      } else if (inType) {
        while (p < n && text[p] !== ';' && text[p] !== endchar) p++;
      } else {
        p = word(p, endchar)[1];
      }
      sep = at(p);
    }
    return { data, sep, end: p };
  }

  const eq = text.indexOf('=');
  if (eq === -1) return false;
  let p = eq + 1;
  if (text[p] === '@') {
    for (;;) {
      const r = part(p + 1, ',');
      if (r.hit) return true;
      if (r.failed) return false;
      if (curlNameIsSecret(r.data)) return true;
      if (r.sep === '') return false;
      p = r.end;
    }
  }
  if (text[p] === '<') {
    const r = part(p + 1, '');
    return r.hit === true || (!r.failed && curlNameIsSecret(r.data));
  }
  return part(p, '').hit === true;
}

const CURL_VARIABLE_FILE_RE = /^%?[A-Za-z0-9_]+(?:\[[0-9]*-[0-9]*\])?@/;

// Whether a curl option outside -F reads a secret file from the value `v`:
// after a leading `@` (-d and the other --data forms, --json, -H, -w,
// --url), after the first `@` when the value holds no `=` (--data-urlencode,
// --url-query), after `name@` or `name[range]@` (--variable), or after
// `ecl:@` (--ech). The name is the rest of the value, unchanged.
function curlAtValueOpensSecret(v) {
  if (v[0] === '@' && curlNameIsSecret(v.slice(1))) return true;
  const a = v.indexOf('@');
  if (a !== -1 && v.indexOf('=') === -1 && curlNameIsSecret(v.slice(a + 1))) return true;
  const m = CURL_VARIABLE_FILE_RE.exec(v);
  if (m && curlNameIsSecret(v.slice(m[0].length))) return true;
  return v.startsWith('ecl:@') && curlNameIsSecret(v.slice(5));
}

// curl opens a file named inside an option value as well as one given as its own
// `@file` word (#5779): `-d@f`, `-H@f`, `--data-urlencode name@f`, `--variable
// name@f`, `-F name=@f`, `-F name=<f`, `-F 'k=v;headers=@f'`. Holding no table of
// curl's options, the guard reads each curl argument both as a -F value, under
// every grammar curl has shipped, and as a value of the options that read `@file`.
// A value attached to short options (`-d@f`, `-sd@f`, `-Fk=@f`) needs no reading of
// its own: option letters hold no `=` or `@`, and where an `=` stops the first-`@`
// reading (`-d@a=b/f`), the file's last path segment is the word's, judged as every
// operand is. curl 8.23's `--option=value` is read the same way after the `--name=`
// (`--form=k=@f`), and as the whole word. The cost is a fail-safe denial where a
// word is read another way than its option gives it (`-d k=@.env`, a URL's `user@`
// part, `--form-string f=@.env`, `--data-urlencode n=@.env`), pinned in tests. A name
// assigned a literal here (`f=.env; curl -d @$f`) and a `${…}` default are expanded;
// what else the shell builds (`curl -T .e*`) is judged as written (Documented gaps).
function curlValueNamesSecret(text) {
  const option = CURL_LONG_OPTION_RE.exec(text);
  return curlWordNamesSecret(text) || (option !== null && curlWordNamesSecret(text.slice(option[0].length)));
}

// `check` over a curl word as written and over each expansion of its `${…}`
// defaults (paramVariants, #6132), as an operand is judged: `curl -d@${f:-.env}`
// opens `.env`. A word past the expansion's bounds is judged secret. The reader
// budget is charged for building the expansions, before they are built, and for
// each one judged.
function curlExpansionMatches(text, check) {
  if (check(text)) return true;
  chargeReader(((text.split('${').length - 1) * text.length) >> 4);
  const variant = paramVariantsMatch(text, (v, quoted) => { chargeReader(v.length); return check(v, quoted); });
  if (variant === null) return false;
  if (variant === text) curlOpened = text;
  return true;
}

function curlWordOpensSecret(text) {
  if (!text.includes('${')) return curlExpansionMatches(text, (v) => curlValueNamesSecret(v) || curlAttachedCertNamesSecret(v));
  // The shell splits an expansion's blanks into fields (paramVariantsMatch), and a word's own blanks outside its `${…}`
  // (quoted, escaped, or inside a `$(…)`) are held apart from them. So a word's own spaces, tabs and newlines, up to
  // a `${` that does not close, are held as three characters the word does not hold, one for each kind, which
  // paramVariantsMatch reads as whitespace. Each expansion is read with the word's blanks restored, and so is each
  // field its own blanks cut (curlFieldsOpenSecret). A word that leaves fewer than three such characters free is
  // judged secret.
  const held = HELD_BLANKS.filter((c) => !text.includes(c)).slice(0, 3);
  if (held.length < 3) {
    curlOpened = text;
    return true;
  }
  const word = holdWordBlanks(text, held);
  const heldRe = new RegExp(`[${held.join('')}]`, 'g');
  const restore = (v) => v.replace(heldRe, (c) => ' \t\n'[held.indexOf(c)]);
  // `quoted`: `v` holds an assigned value in a quoted word, whose blanks cut no field (#6650).
  const opened = curlExpansionMatches(word, (v, quoted) => {
    const value = restore(v);
    return curlValueNamesSecret(value) || curlAttachedCertNamesSecret(value) || (!quoted && curlFieldsOpenSecret(v, restore));
  });
  if (opened && curlOpened === word) curlOpened = text;
  return opened;
}

const HELD_BLANKS = [...'\ufeff\u3000\u205f\u202f\u2029\u2028\u200a\u2009\u2008\u2007\u2006\u2005\u2004\u2003\u2002\u2001\u2000\u1680\u00a0\v\f\r'];

// `text` with its spaces, tabs and newlines outside a `${…}`, up to a `${` that does not close, replaced by `held`'s
// first, second and third character, and a variable written without braces right before a `${` braced (`$p${` to
// `${p}${`), so that the default's text put after it is not read as part of its name (`-$p${o:-E f}`).
function holdWordBlanks(text, held) {
  const hold = (literal) => literal.replace(/[ \t\n]/g, (c) => held[' \t\n'.indexOf(c)]);
  let out = '';
  let pos = 0;
  for (;;) {
    const open = text.indexOf('${', pos);
    let literal = hold(text.slice(pos, open === -1 ? text.length : open));
    if (open !== -1) literal = literal.replace(/\$([A-Za-z_]\w*)$/, (m, name) => `\${${name}}`);
    if (open === -1) return out + literal;
    const close = paramCloseIndex(text, open + 2);
    if (close === -1) return out + literal + text.slice(open);
    out += literal + text.slice(open, close + 1);
    pos = close + 1;
  }
}

// A parameter written without braces: `$p`, `$1`, `$@`, `$*`, `$!` (and `$0`, `$_`).
const BARE_PARAM_RE = /\$(?:[A-Za-z_]\w*|[\d@*!])/g;

// `text` cut into fields at each space, tab and newline outside its `${…}`, each `${…}` being one that paramVariants
// leaves as written (`${p}`, `${@}`, `${q%z}`, `${q:1}`, `${#q}`); null when it holds a default still to be expanded, which
// the next level reads, or a `${}`. From a `${` that does not close, the rest of the text is cut at its blanks.
function curlExpansionFields(text) {
  const fields = [];
  let current = '';
  let pos = 0;
  for (;;) {
    const open = text.indexOf('${', pos);
    const pieces = text.slice(pos, open === -1 ? text.length : open).split(/[ \t\n]+/);
    current += pieces[0];
    for (const piece of pieces.slice(1)) {
      fields.push(current);
      current = piece;
    }
    if (open === -1) break;
    const close = paramCloseIndex(text, open + 2);
    if (close === -1) {
      const pieces = text.slice(open).split(/[ \t\n]+/);
      current += pieces[0];
      for (const piece of pieces.slice(1)) {
        fields.push(current);
        current = piece;
      }
      break;
    }
    const inner = text.slice(open + 2, close);
    if (inner === '' || paramOperatorEnd(inner) !== -1) return null;
    current += text.slice(open, close + 1);
    pos = close + 1;
  }
  fields.push(current);
  return fields;
}

// A field of curlExpansionFields with parameters taken out, as if unset: BARE_PARAM_RE's, and each `${…}` that closes.
// `$0` and `${#q}` hold text, as `$_` does after most commands, so reading them as unset errs toward a denial.
function withoutBareParams(field) {
  let out = '';
  let pos = 0;
  for (;;) {
    const open = field.indexOf('${', pos);
    const close = open === -1 ? -1 : paramCloseIndex(field, open + 2);
    out += field.slice(pos, close === -1 ? field.length : open).replace(BARE_PARAM_RE, '');
    if (close === -1) return out;
    pos = close + 1;
  }
}

// Whether a field of `text`, an expansion of a curl word with its own blanks held, cut by curlExpansionFields and
// restored by `restore`, names a secret as an operand or a curl value (`-T f`, `-d @f`), or is a cert option's value that
// does (`-E f:pw`). For the cert option, a parameter withoutBareParams takes out reads as empty (`$p${o:--E f:pw}`).
// The blanks of a quoted or escaped default are cut too, as paramVariantsMatch cuts them in a word with no blank of its
// own: a fail-safe denial (`-d "a b ${m:-see .env}"`). An expansion that still holds a default is read at the next level.
function curlFieldsOpenSecret(text, restore) {
  const cut = curlExpansionFields(text);
  if (cut === null || cut.length < 2) return false;
  const bare = cut.map(withoutBareParams);
  const fields = cut.map(restore);
  return fields.some((f, i) => {
    if (operandNamesSecret(f)) {
      curlOpened = f;
      return true;
    }
    return curlValueNamesSecret(f) || curlAttachedCertNamesSecret(f) || (i > 0 && curlTakesCertValue(restore(bare[i - 1])) && curlCertNamesSecret(restore(bare[i])));
  });
}

function curlCertValueOpensSecret(v) {
  return curlExpansionMatches(v, curlCertNamesSecret);
}

const CURL_LONG_OPTION_RE = /^--[A-Za-z0-9-]+=/;

function curlWordNamesSecret(text) {
  const closers = text.includes('"') ? curlQuoteClosers(text) : null;
  for (const g of CURL_FORM_GRAMMARS) {
    if (curlFormOpensSecret(text, g, closers)) return true;
  }
  return curlAtValueOpensSecret(text);
}

// curl's --cert (-E) and --proxy-cert take `file:password`. Unlike the values
// above, a `file:password` reading would find a file in data curl sends
// (`-d 'mount=/app/.env:ro'`) or in a URL, so it is applied only to the value
// of one of those options: the word after `--cert`, `--proxy-cert` or a short
// cluster ending in `E` (`-E`, `-sE`, `-#E`), the rest of a cluster after its
// `E` (`-Ef:pw`, `-s#Ef:pw`), or the part after `=` (`--cert=f:pw`, 8.23).
// Every prefix of either long name shorter than the name is ambiguous with
// `--cert-type` / `--proxy-cert-type` where curl takes abbreviations (8.5).
// curl reads `--expand-<option>` as `<option>`, so `--expand-cert` is one too,
// and through 8.5 it matched long names in any case (`--CERT`).
const CURL_CERT_OPTIONS = new Set(['--cert', '--proxy-cert']);
const CURL_CERT_CLUSTER_RE = /^-[A-Za-z0-9#:]*?E/;

function isCurlCertOption(name) {
  const n = name.toLowerCase();
  return CURL_CERT_OPTIONS.has(n.startsWith('--expand-') ? '--' + n.slice(9) : n);
}

// The value a cert option holds within `text`, or null.
function curlAttachedCertValue(text) {
  const eq = text.indexOf('=');
  if (eq !== -1 && isCurlCertOption(text.slice(0, eq))) return text.slice(eq + 1);
  const m = CURL_CERT_CLUSTER_RE.exec(text);
  return m && m[0].length < text.length ? text.slice(m[0].length) : null;
}

// Whether `text` is a cert option whose value is the next word.
function curlTakesCertValue(text) {
  if (isCurlCertOption(text)) return true;
  const m = CURL_CERT_CLUSTER_RE.exec(text);
  return m !== null && m[0].length === text.length;
}

// The file a cert value names, read as curl's parse_cert_parameter
// (src/tool_getparam.c) reads it: up to the first `:` not escaped by `\`, with
// `\:` and `\\` standing for `:` and `\`, and a `pkcs11:` URI kept whole. On
// Windows a drive letter's colon (`C:\f:pw`) is part of the name; the guard
// does not know the platform, so it judges both names.
function curlCertNamesSecret(v) {
  if (/^pkcs11:/i.test(v)) return curlNameIsSecret(v);
  let name = '';
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === '\\') {
      const next = v[i + 1];
      if (next === undefined) {
        name += '\\';
      } else {
        name += next === '\\' || next === ':' ? next : '\\' + next;
        i++;
      }
    } else if (ch !== ':') {
      name += ch;
    } else if (i === 1 && (v[2] === '\\' || v[2] === '/') && /[A-Za-z]/.test(v[0])) {
      if (curlNameIsSecret(name)) return true;
      name += ':';
    } else {
      break;
    }
  }
  return curlNameIsSecret(name);
}

// Whether curl, given words[k] as an argument, opens a secret as the value of a
// cert option in the word before it: a word that starts with `-` or a `${…}`, or
// one whose expansion's last field is the option (curlWordEndsInCertOption).
// curlWordOpensSecret judges a value in its option's own word.
function curlCertOpensSecret(words, k) {
  if (k === 0) return false;
  const prev = words[k - 1].text;
  if (/^(?:-|\$\{)/.test(prev) && curlExpansionMatches(prev, curlTakesCertValue)) return curlCertValueOpensSecret(words[k].text);
  if (!prev.includes('${') || !curlCertValueOpensSecret(words[k].text)) return false;
  const opened = curlOpened;
  const takes = curlWordEndsInCertOption(prev);
  curlOpened = opened;
  return takes;
}

// Whether the last field of an expansion of `text`, a curl word holding a `${…}`, is a cert option whose value is the
// next word (`a${o:- -E} f:pw`, `"a b"${o:- -E } f:pw`): the word's own blanks held as curlWordOpensSecret holds them,
// the expansion cut by curlExpansionFields, an empty field (which a blank at its end leaves) passed over, and a parameter
// withoutBareParams takes out read as empty, as curlFieldsOpenSecret reads a cert option. A word that leaves fewer than
// three blank characters free is judged one.
function curlWordEndsInCertOption(text) {
  const held = HELD_BLANKS.filter((c) => !text.includes(c)).slice(0, 3);
  if (held.length < 3) return true;
  const heldRe = new RegExp(`[${held.join('')}]`, 'g');
  const restore = (v) => v.replace(heldRe, (c) => ' \t\n'[held.indexOf(c)]);
  return curlExpansionMatches(holdWordBlanks(text, held), (v) => {
    const cut = curlExpansionFields(v);
    const fields = cut === null ? [] : cut.filter((f) => f !== '');
    return fields.length > 0 && curlTakesCertValue(restore(withoutBareParams(fields[fields.length - 1])));
  });
}

function curlAttachedCertNamesSecret(text) {
  const v = curlAttachedCertValue(text);
  return v !== null && curlCertNamesSecret(v);
}

// find's actions that run the words after them, up to `;` (or `+` after
// `{}`), as a command.
const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

// Commands whose documented job is to run another command, other than the
// wrappers resolveCommand unwraps and xargs/find, whose command position is
// read exactly. Their options differ per command, so under them curl's
// arguments start after the first operand whose last segment is curl, as for
// every command before #5779's review narrowed the rule to commands that run
// curl. A command that runs one only through a subcommand or an option
// (`uv run`, `kubectl exec`, `docker compose exec`, `fd -x`) names those
// words, and a curl word counts only after one of them: `uv pip install curl …`
// runs no curl. A subcommand counts only as the command's first operand (or
// first two, `compose exec`) past its options, so `kubectl get exec curl …`
// runs none; an option's run word counts anywhere. Keys are matched without a
// Windows `.exe`, `.cmd` or `.bat` suffix (`docker.exe`, `npx.cmd`).
const CURL_WORD_LAUNCHERS = new Map([
  // Run their operands as a command.
  ...[
    // process, scheduling, privilege and namespace runners
    'watch', 'ionice', 'taskset', 'chrt', 'flock', 'nsenter', 'unshare', 'chroot',
    'runuser', 'setpriv', 'pkexec', 'run0', 'gosu', 'su-exec', 'systemd-run',
    'systemd-inhibit', 'systemd-nspawn', 'bwrap', 'flatpak-spawn', 'prlimit',
    'numactl', 'cpulimit', 'setarch', 'arch', 'caffeinate', 'sandbox-exec', 'chpst',
    'tini', 'dumb-init', 'faketime', 'eatmydata', 'unbuffer', 'chronic',
    'catchsegv', 'xvfb-run', 'wsl', 'wine',
    // tracers, debuggers and profilers
    'strace', 'ltrace', 'valgrind', 'heaptrack',
    // job runners and file-event runners
    'parallel', 'sem', 'entr', 'busybox',
    // network wrappers
    'torsocks', 'torify', 'tsocks', 'proxychains', 'proxychains4', 'trickle',
    'firejail',
    // package runners that take the command as their operands
    'npx', 'bunx', 'uvx',
  ].map((name) => [name, null]),
  // Run a command only after one of these words.
  ['gdb', new Set(['--args', '-args'])],
  ['perf', new Set(['record', 'stat', 'trace'])],
  ['rr', new Set(['record'])],
  ['fd', new Set(['-x', '--exec', '-X', '--exec-batch'])],
  ['fdfind', new Set(['-x', '--exec', '-X', '--exec-batch'])],
  ['pueue', new Set(['add'])],
  ['scl', new Set(['enable'])],
  ['toolbox', new Set(['run'])],
  ['distrobox', new Set(['enter'])],
  // Container runners: a word pair is a subcommand group's subcommand.
  ...['docker', 'podman', 'nerdctl'].map((name) => [name, new Set([
    'exec', 'run', 'compose exec', 'compose run', 'container exec', 'container run',
    ...(name === 'podman' ? ['unshare'] : []),
  ])]),
  ['docker-compose', new Set(['exec', 'run'])],
  ['podman-compose', new Set(['exec', 'run'])],
  ['lxc', new Set(['exec'])],
  ['incus', new Set(['exec'])],
  ['kubectl', new Set(['exec', 'run', 'debug', 'alpha debug'])],
  ['oc', new Set(['exec', 'run', 'debug', 'alpha debug', 'rsh'])],
  ['dotenv', new Set(['run', '--'])],
  ['dotenvx', new Set(['run'])],
  ['op', new Set(['run'])],
  ['doppler', new Set(['run'])],
  ['infisical', new Set(['run'])],
  ['aws-vault', new Set(['exec'])],
  ['direnv', new Set(['exec'])],
  ['mise', new Set(['exec', 'x'])],
  ['asdf', new Set(['exec'])],
  ['npm', new Set(['exec', 'x'])],
  ['pnpm', new Set(['exec', 'dlx'])],
  // `yarn workspace <name> exec` names a workspace before the run word, so the
  // group word itself counts; `workspaces foreach` runs a command in each.
  ['yarn', new Set(['exec', 'dlx', 'workspace', 'workspaces foreach'])],
  ['bun', new Set(['x'])],
  ['uv', new Set(['run', 'tool run'])],
  ['poetry', new Set(['run'])],
  ['pipenv', new Set(['run'])],
  ['pdm', new Set(['run'])],
  ['hatch', new Set(['run', 'env run'])],
  ['rye', new Set(['run'])],
  ['pixi', new Set(['run', 'exec'])],
  ['pipx', new Set(['run'])],
  ['conda', new Set(['run'])],
  ['mamba', new Set(['run'])],
  ['micromamba', new Set(['run'])],
  ['bundle', new Set(['exec'])],
  ['nix', new Set(['run', 'shell', 'develop'])],
]);

// Which operands curl takes as its arguments (#5779): every one when curl is
// the segment's command, and those after a curl that a launcher runs as a
// command — xargs's sub-command, or the command of a find -exec / -execdir /
// -ok / -okdir action, each past the wrappers resolveCommand unwraps
// (`xargs sudo curl …`) — and, under a CURL_WORD_LAUNCHERS command, those
// after its first curl word (`watch -n 5 curl …`), or after the first curl
// word past the word it runs a command by (`uv run curl …`). Only those
// operands get curl's value reading. A `curl` word anywhere else is an operand
// (`grep curl …`, `apt-get install curl …`), so the words after it are judged
// as before.
// Whether operand `k` is one of curl's arguments that opens a secret. The
// argument map is built once per operand list. A helper, not a local in
// scanCommand, so that function's stack frame stays next's size and the plain
// reading overflows, which denies a command as `command-too-complex`, at the
// depth next's does.
const curlArgumentsByOperands = new WeakMap();
function curlOperandOpensSecret(base, operands, k) {
  let args = curlArgumentsByOperands.get(operands);
  if (args === undefined) {
    args = curlArguments(base, operands);
    curlArgumentsByOperands.set(operands, args);
  }
  return Boolean(args[k]) && (curlWordOpensSecret(operands[k].text) || curlCertOpensSecret(operands, k));
}

function curlArguments(base, operands) {
  const marks = new Uint8Array(operands.length);
  markCurlArguments(base, operands, 0, operands.length, marks, 0);
  return marks;
}

// Marks words[from..to) when `base`, the command they belong to, is curl, and
// follows a launcher to the command it runs. Each level handles a range of the
// segment's words once, and MAX_NESTING_DEPTH bounds the levels.
function markCurlArguments(base, words, from, to, marks, depth) {
  if (CURL_COMMANDS.has(base)) {
    marks.fill(1, from, to);
    return;
  }
  if (depth >= MAX_NESTING_DEPTH) return;
  if (base === 'xargs') {
    const sub = xargsCommandIndex(words, from, to);
    if (sub !== -1) markLaunchedCurl(words, sub, to, marks, depth + 1);
  } else if (CURL_WORD_LAUNCHERS.has(launcherKey(base))) {
    // Options differ per launcher, so the command is the first curl word,
    // after the subcommand or option, if any, that the launcher runs it by.
    const key = launcherKey(base);
    const start = launcherRunIndex(words, from, to, CURL_WORD_LAUNCHERS.get(key), LAUNCHER_PAIR_OPTIONS.get(key));
    if (start === -1) return;
    const container = CONTAINER_LAUNCHERS.has(key);
    for (let k = start; k < to; k++) {
      if (CURL_COMMANDS.has(launchedCurlName(words[k].text, container))) {
        if (depth > 0 || !launcherRunsSearch(key, words, from, to)) marks.fill(1, k + 1, to);
        return;
      }
    }
  } else if (base === 'find') {
    for (let j = from; j < to; j++) {
      if (!FIND_ACTIONS.has(words[j].text)) continue;
      let end = j + 1;
      while (end < to && !isFindExecEnd(words, end)) end++;
      markLaunchedCurl(words, j + 1, end, marks, depth + 1);
      j = end;
    }
  }
}

// Launchers whose first operand is the command they run, and the container
// runners whose `exec NAME` runs the word after.
const COMMAND_FIRST_LAUNCHERS = new Set([
  'watch', 'caffeinate', 'ionice', 'strace', 'ltrace', 'eatmydata', 'unbuffer', 'chronic', 'xvfb-run',
  'torsocks', 'torify', 'tsocks', 'proxychains', 'proxychains4', 'npx', 'bunx', 'uvx',
]);
const EXEC_LAUNCHERS = new Set(['docker', 'podman', 'nerdctl']);

// Whether the command the segment's own launcher runs is a search tool
// (SEARCH_TOOLS), whose pattern a curl word then is
// (`caffeinate grep curl 'x@.env' f`). Only where no option stands between, which
// could take a word or not: the tool, by its bare name, is the first operand, or
// the word after `uv run` or `exec NAME`. A launcher run by xargs, find or another
// launcher is left out: xargs can put another word in the tool's place. `watch`
// hands its words to a shell, so there none of the words after the tool may hold
// what starts another command.
function launcherRunsSearch(key, words, from, to) {
  let at = from;
  if (key === 'uv') {
    if (words[from].text !== 'run') return false;
    at = from + 1;
  } else if (EXEC_LAUNCHERS.has(key)) {
    if (words[from].text !== 'exec' || !/^[A-Za-z0-9][\w.-]*$/.test(words[from + 1].text)) return false;
    at = from + 2;
  } else if (!COMMAND_FIRST_LAUNCHERS.has(key)) {
    return false;
  }
  if (at >= to || !SEARCH_TOOLS.has(canonicalName(words[at].text.replace(/\.exe$/i, '')))) return false;
  return key !== 'watch' || !words.slice(at + 1, to).some((w) => /[;&|<>(){}$`\n]/.test(w.text));
}

// A launcher's `.cmd` or `.bat` script is the launcher too, whether or not it is in SCRIPT_SUFFIX_NAMES.
function launcherKey(base) {
  return canonicalName(base.replace(/\.(cmd|bat)$/, ''));
}

// Index of the first of words[from..to) that a launcher with `runWords` may
// run as a command, or -1. With no run words, every operand may be. Otherwise
// an option run word (`--args`, `-x`) counts anywhere, and a subcommand run
// word only as the first operand past the options, or the second after a
// subcommand group (`compose exec`). An operand right after an option with no
// `=` may be that option's value (`kubectl -n ns exec`), so the subcommand may
// still follow it; an option whose value is itself a run word
// (`docker --context run …`) is read as running a command, the safe side.
// `pairOptions` names the options that take two values (`nix --option k v`).
function launcherRunIndex(words, from, to, runWords, pairOptions) {
  if (runWords === null) return from;
  let group = '';
  let subcommand = true;
  let optionValues = 0;
  for (let k = from; k < to; k++) {
    const t = words[k].text;
    if (t.length > 1 && t[0] === '-') {
      if (runWords.has(t)) return k + 1;
      optionValues = pairOptions && pairOptions.has(t) ? 2 : t.includes('=') ? 0 : 1;
      continue;
    }
    if (!subcommand) continue;
    const sub = group + t;
    if (runWords.has(sub)) return k + 1;
    if (isRunWordGroup(runWords, sub)) {
      group = sub + ' ';
      optionValues = 0;
    } else if (optionValues > 0) {
      optionValues--;
    } else {
      subcommand = false;
    }
  }
  return -1;
}

function isRunWordGroup(runWords, sub) {
  for (const w of runWords) {
    if (w.length > sub.length && w[sub.length] === ' ' && w.startsWith(sub)) return true;
  }
  return false;
}

// Launcher options that take two values, so two operands after one may be
// its values rather than the subcommand.
const LAUNCHER_PAIR_OPTIONS = new Map([
  ['nix', new Set(['--option', '--arg', '--argstr', '--override-input', '--override-flake'])],
]);

// Container runners: an operand may be an image, `--entrypoint=` names the
// command, and kubectl's and oc's `--image=` names the image they run.
const CONTAINER_LAUNCHERS = new Set(['docker', 'podman', 'nerdctl', 'docker-compose', 'podman-compose', 'kubectl', 'oc']);
const CONTAINER_VALUE_PREFIXES = ['--entrypoint=', '--image='];

// A launched command word's name. Under a container runner the value of
// `--entrypoint=` or `--image=` counts as the word, and an image reference
// (a word with a `/` repository path) loses its `:tag` or `@digest`
// (`docker run curlimages/curl:8.5.0 …`, `kubectl run t
// --image=curlimages/curl:8.5.0 -- …` run curl). Any other word is read whole
// (`scp curl@host:f` names no curl).
function launchedCurlName(text, container) {
  if (!container) return commandName(text);
  const prefix = CONTAINER_VALUE_PREFIXES.find((p) => text.startsWith(p));
  const word = prefix ? text.slice(prefix.length) : text;
  const name = commandName(word);
  if (!word.includes('/')) return name;
  const cut = name.search(/[:@]/);
  return cut > 0 ? name.slice(0, cut) : name;
}

// `;` ends a find action's command, and so does `+` right after `{}`.
function isFindExecEnd(words, k) {
  const t = words[k].text;
  return t === ';' || (t === '+' && words[k - 1].text === '{}');
}

// words[from..to) is a command a launcher runs: find its command word past the
// wrappers resolveCommand unwraps, and mark that command's arguments.
function markLaunchedCurl(words, from, to, marks, depth) {
  const c = launchedCommandIndex(words, from, to);
  if (c !== -1) markCurlArguments(commandName(words[c].text), words, c + 1, to, marks, depth);
}

// Index of the command word in words[from..to) that a launcher runs, past the
// wrappers resolveCommand unwraps and their own options, or -1. Unlike a
// shell, a launcher execs a leading `VAR=value` word, so none is skipped.
function launchedCommandIndex(words, from, to) {
  const wrappers = furtherReading ? FURTHER_WRAPPERS : WRAPPERS;
  const pending = words.slice(from, to).reverse();
  while (pending.length) {
    const spec = wrappers.get(commandName(pending[pending.length - 1].text));
    if (!spec) break;
    pending.pop();
    skipWrapperArgs(pending, spec, false);
  }
  return pending.length ? to - pending.length : -1;
}

// lastSegment(text).toLowerCase(), read by hand in one pass: lastSegment's
// trailing-separator regex backtracks on a long run of separators, and the
// launched-command words reach here.
function commandName(text) {
  let end = text.length;
  while (end > 0 && (text[end - 1] === '/' || text[end - 1] === '\\')) end--;
  let seg = end;
  while (seg > 0 && text[seg - 1] !== '/' && text[seg - 1] !== '\\') seg--;
  return canonicalName(text.slice(seg, end).toLowerCase());
}

// #5825: request tools that open a file named after an `@` in a field or request item and send its contents.
//   gh api -F/--field key=@path   (`-f`/`--raw-field` never reads a file; `@-` is stdin)
//   http / https (httpie) items   key=@path  key:=@path  key==@path  Header:@path  key@path[;type=…]
// An httpie item splits at its first separator, so only an `@` form that comes first reads a file, and a key may
// escape a separator with a backslash. Linear in the word: the key run stops at the first separator character.
const HTTPIE_FILE_ITEM_RE = /^(?:[^=:@\\]|\\.)*(?:==@|:=@|=@|:@|@)([\s\S]+)$/;
// gh api short options that take a value: in a cluster the rest of the word is that option's value, not more flags.
const GH_VALUE_SHORT_FLAGS = 'HXqtpf';
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', '!', 'while', 'until', 'if']);

// `do gh api …`, `then http …`, `! gh api …`: the command word follows the shell keyword, so it is resolved again.
function skipShellKeywords(cmd) {
  const table = furtherReading ? FURTHER_WRAPPERS : WRAPPERS;
  let current = cmd;
  for (let again = false; SHELL_KEYWORDS.has(current.base) && current.operands.length > 0; again = true) {
    const words = current.operands;
    // Only a wrapper between two keywords (`! env ! cat`) brings the walk here again, over words it has read.
    if (again) chargeReader(words.length);
    // A run of keywords is passed in place, with resolveCommand's own steps, and resolved once.
    const pending = words.slice().reverse();
    // How many words were left before and after the last keyword passed.
    let before = words.length;
    let after = words.length;
    for (;;) {
      const size = pending.length;
      skipShellPrefixes(pending, []);
      if (pending.length < 2) break;
      const written = writtenName(pending[pending.length - 1].text);
      const name = canonicalName(written);
      if (!SHELL_KEYWORDS.has(name) || table.has(name)) break;
      pending.pop();
      before = size;
      after = pending.length;
    }
    helperSteps += words.length;
    // Where only assignments follow the last keyword, the command is that keyword's.
    const next = resolveCommand(after === words.length ? words : words.slice(words.length - after))
      ?? (after === words.length ? null : resolveCommand(words.slice(words.length - before)));
    if (!next) break;
    current = next;
  }
  return current;
}

// How `-F` reaches a gh word: `{ value }` attached (`-Fk=v`, `-F=k=v`, a cluster `-iFk=v`), `{ value: null }` when the
// value is the next word (`-F`, `-iF`), or null when the word carries no `-F`. A manual scan, not a regex: the first
// `F` of a letter run decides, whatever follows it (a lazy pattern backtracked quadratically on a long run).
function ghFieldOption(text) {
  if (!text.startsWith('-') || text.startsWith('--')) return null;
  for (let i = 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === 'F') {
      const rest = text.slice(i + 1);
      if (rest === '') return { value: null };
      return { value: rest.startsWith('=') ? rest.slice(1) : rest };
    }
    if (!CLUSTER_FLAG_CHAR_RE.test(ch) || GH_VALUE_SHORT_FLAGS.includes(ch)) return null;
  }
  return null;
}

// The text of the operand whose `@path` names a secret for `gh api` / httpie, or null. `base` is the resolved command word.
function requestItemSecretRead(base, operands) {
  const command = canonicalName(base);
  if (command === 'gh' && operands.length > 0 && operands[0].text === 'api') {
    for (let k = 1; k < operands.length; k++) {
      const text = operands[k].text;
      let field = null;
      if (text === '--field') field = operands[k + 1] ? operands[k + 1].text : null;
      else if (text.startsWith('--field=')) field = text.slice('--field='.length);
      else {
        const option = ghFieldOption(text);
        if (option) field = option.value !== null ? option.value : (operands[k + 1] ? operands[k + 1].text : null);
      }
      if (field === null) continue;
      const eq = field.indexOf('=');
      if (eq === -1) continue;
      const value = field.slice(eq + 1);
      if (value.startsWith('@') && value !== '@-' && namesSecretVariant(value.slice(1))) return text;
    }
    return null;
  }
  if (command === 'http' || command === 'https') {
    // `http [METHOD] URL [ITEM…]`: the URL is not an item (`http example.com/a@.env` reads nothing).
    const positionals = operands.filter((operand) => !operand.text.startsWith('-'));
    const urlIndex = positionals.length > 0 && /^[A-Za-z]+$/.test(positionals[0].text) ? 1 : 0;
    positionals.forEach((operand, index) => {
      if (index === urlIndex) operand.isUrl = true;
    });
    for (const operand of positionals) {
      if (operand.isUrl) continue;
      const item = HTTPIE_FILE_ITEM_RE.exec(operand.text);
      // `file@path;type=mime` and `;filename=` follow the path after a `;`: both readings are judged.
      if (item && (namesSecretVariant(item[1]) || namesSecretVariant(item[1].split(';')[0]))) return operand.text;
    }
  }
  return null;
}

// `NAME=value`, or bash's appending `NAME+=value`.
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// The assignment words of the reading from before #5492 (commandReadings), which took `NAME+=value` for a command.
const EARLIER_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
// The further reading's prefix assignment: bash and zsh also take `NAME+=value`
// and a subscripted `NAME[sub]=value` / `NAME[sub]+=value` in front of a command
// and run the command. A subscript may hold brackets (`a[b[1]]=x`), so the
// bracket span is greedy; one word, so the span ends inside it. bash keeps a
// subscript's blanks in the word (`a[x y]=1`): the tokenizer's `[` branch
// joins those under this reading (subscriptClose).
const FURTHER_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[\s\S]*\])?\+?=/;
// Builtins whose `NAME=value` operands set (and may export) a variable.
const DECLARATION_BUILTINS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);

// The name an ASSIGNMENT_RE text sets, its value, and whether it appends (`NAME+=value`).
function assignmentParts(text) {
  const eq = text.indexOf('=');
  const append = text[eq - 1] === '+';
  return { name: text.slice(0, append ? eq - 1 : eq), value: text.slice(eq + 1), append };
}

// `-c`, or a combined short flag ending in `c` (`-lc`, `-ec`, `-euc`): mode c.
const DASH_C_RE = /^-[A-Za-z]*c$/;

const GROUPING_SEPS = new Set(['(', ')', '{', '}']);

// Reserved words that may stand before a command (and so before a `{` group) in the same segment.
const RESERVED_BEFORE_COMMAND = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
// Command words that take a compound body after words of their own, so a `{` after them may still open a group.
// A compound command's closer (`esac`, `fi`, `done`, `end`) at the head of a segment ends a zsh `while` condition, so a `{` after it is the body.
const COMPOUND_BODY_HEADS = new Set(['function', 'coproc', 'time', 'for', 'foreach', 'select', 'repeat', 'case', 'always', '[[', 'esac', 'fi', 'done', 'end']);
// Reserved words that introduce a condition, after which zsh takes a `{` body instead of `then`/`do`.
const CONDITION_WORDS = new Set(['if', 'elif', 'while', 'until']);
// A word that sets a variable before a command (`A=1`, `a[0]+=x`).
const ASSIGNMENT_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;

// How many words the option `word` occupies for wrapper `spec`: 2 when it
// takes a separate value word, else 1.
function wrapperOptionWidth(word, spec) {
  if (word.startsWith('--')) {
    if (word.includes('=')) return 1;
    // getopt_long takes an exact match over any longer option it prefixes
    // (`sudo --login` is not `--login-class`), else any unambiguous prefix (`--adj 5`).
    if ((spec.flags || []).includes(word)) return 1;
    return word.length > 2 && (spec.long || []).some((l) => l.startsWith(word)) ? 2 : 1;
  }
  const valued = spec.short || '';
  for (let i = 1; i < word.length; i++) {
    if (valued.includes(word[i])) return i === word.length - 1 ? 2 : 1; // `-n5` carries its value
  }
  return 1;
}

// #5514: when `word` is the wrapper's split option (env's `-S` /
// `--split-string`), the string it carries, or null when the string is the
// next word; undefined for any other word.
function splitOptionValue(word, spec) {
  if (!spec.split) return undefined;
  if (word.startsWith('--')) {
    const eq = word.indexOf('=');
    const name = eq === -1 ? word : word.slice(0, eq);
    if (name.length <= 2 || !spec.split.long.startsWith(name)) return undefined;
    return eq === -1 ? null : word.slice(eq + 1);
  }
  const valued = spec.short || '';
  for (let i = 1; i < word.length; i++) {
    if (!valued.includes(word[i])) continue;
    if (word[i] !== spec.split.short) return undefined; // the value of another option
    return i === word.length - 1 ? null : word.slice(i + 1);
  }
  return undefined;
}

const ENV_S_ESCAPES = { f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const ENV_S_BLANKS = ' \t\n\v\f\r';
const ENV_S_VAR_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/y;

// The words `env -S STRING` splits STRING into, by GNU env's rules rather than
// the shell's: blanks separate outside quotes; single quotes keep everything but
// `\\` and `\'`; outside them `\_` separates (a space inside double quotes),
// `\c` ends the string, `\f \n \r \t \v` are those characters and
// `\" \# \$ \' \\` the character itself; `#` starting a word starts a comment;
// `${VAR}` outside single quotes is env's own expansion, of a value not known
// here: kept as written, or under `vars: 'drop'` deleted, as an unset name
// expands (no word of its own, and a `#` after it still starts a comment).
// Under `escapes: 'bsd'` a backslash before a blank is that blank; under
// 'uutils' a backslash before a newline is removed, inside quotes too, and a
// comment runs to the next newline, after which splitting goes on. Where env
// would reject the string, the words read up to that point are returned.
function splitEnvString(value, dialect = envSReading) {
  const words = [];
  let word = '';
  let inWord = false;
  let quote = '';
  const end = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (dialect.escapes === 'uutils' && ch === '\\' && value[i + 1] === '\n') {
      i++;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = '';
      else if (ch === '\\' && (value[i + 1] === '\\' || value[i + 1] === "'")) word += value[++i];
      else word += ch;
      continue;
    }
    if (ch === '"' || (ch === "'" && quote === '')) {
      quote = quote === ch ? '' : ch;
      inWord = true;
      continue;
    }
    if (quote === '' && ENV_S_BLANKS.includes(ch)) {
      end();
      continue;
    }
    if (quote === '' && ch === '#' && !inWord) {
      if (dialect.escapes !== 'uutils') break;
      const eol = value.indexOf('\n', i);
      if (eol === -1) break;
      i = eol;
      continue;
    }
    if (ch === '$' && value[i + 1] !== '{') break;
    if (ch === '$' && dialect.vars === 'drop') {
      ENV_S_VAR_RE.lastIndex = i;
      if (ENV_S_VAR_RE.test(value)) {
        i = ENV_S_VAR_RE.lastIndex - 1;
        continue;
      }
    }
    if (ch === '\\') {
      const next = value[++i];
      if (next === '_' && quote === '') {
        end();
        continue;
      }
      if (next === '_') word += ' ';
      else if (next !== undefined && ENV_S_ESCAPES[next]) word += ENV_S_ESCAPES[next];
      else if (next !== undefined && '"#$\'\\'.includes(next)) word += next;
      else if (dialect.escapes === 'bsd' && next !== undefined && ENV_S_BLANKS.includes(next)) word += next;
      else break; // `\c`, or an escape env rejects
      inWord = true;
      continue;
    }
    word += ch;
    inWord = true;
  }
  end();
  return words;
}

// Pushes the words `value` splits into onto `pending`, to be read next. A
// string split out of a split string is one level deeper; past
// MAX_NESTING_DEPTH it is not read, and splitTooDeep makes the command deny.
function pushSplitWords(pending, value, source) {
  const depth = (source.splitDepth || 0) + 1;
  if (depth > MAX_NESTING_DEPTH) {
    splitTooDeep = true;
    return;
  }
  const words = splitEnvString(value);
  for (let k = words.length - 1; k >= 0; k--) {
    pending.push({ kind: 'word', text: words[k], quoted: 'none', seg: source.seg, splitDepth: depth });
  }
}

// Pops a wrapper's own options, assignments and positional operands
// (`-n 5`, `-i A=1`, `-s KILL 5`, `--`) off `pending`, the words still to
// read with the next one last, and returns the words it popped, in order. The
// walk is the one before #5514, with one addition: `env -S STRING` puts the
// words STRING splits into where the option stood, and env goes on reading
// options (#5514). `splitting` is false for a walk that must keep word indices (launchedCommandIndex).
function skipWrapperArgs(pending, spec, splitting = envSReading.split, earlier = false) {
  const top = () => pending[pending.length - 1].text;
  const assigns = spec.assigns === true ? (earlier ? EARLIER_ASSIGNMENT_RE : ASSIGNMENT_RE) : spec.assigns;
  const taken = [];
  const take = () => {
    const word = pending.pop();
    if (word !== undefined) taken.push(word);
    return word;
  };
  if (spec.count) {
    take();
    return taken;
  }
  // Whether the word popped last is `--` (dashDashEndsAssigns).
  const afterDashDash = () => taken.length > 0 && taken[taken.length - 1].text === '--';
  let optionsEnded = false;
  let sawAssignment = false;
  while (pending.length) {
    const text = top();
    // While the wrapper reads options, a word starting with `-` is one, `=` or not (`--unset=A`, `--split-string=…`);
    // env's end at its first assignment, sudo's do not.
    const optionWord = !optionsEnded && !(spec.dash && sawAssignment) && text.length > 1 && text.startsWith('-');
    if (assigns && !optionWord && !(spec.dashDashEndsAssigns && afterDashDash()) && assigns.test(text)) {
      sawAssignment = true;
      take();
    } else if (!optionsEnded && text === '--') {
      optionsEnded = true;
      take();
    } else if (spec.dash && !sawAssignment && text === '-' && (!optionsEnded || (afterDashDash() && dashAfterEndIsOption()))) {
      // GNU env: a lone `-` is `-i` (#6749) while options are read, which stops at the
      // first assignment; the command word is still ahead.
      take();
    } else if (!optionsEnded && text.length > 1 && text.startsWith('-')) {
      const word = take();
      const split = splitOptionValue(text, spec);
      if (split !== undefined) splitSeen = true;
      if (split === undefined || !splitting) {
        if (wrapperOptionWidth(text, spec) === 2) take();
      } else if (split === null) {
        const value = take();
        if (value) pushSplitWords(pending, value.text, value);
      } else {
        pushSplitWords(pending, split, word);
      }
    } else {
      break;
    }
  }
  for (let n = 0; n < (spec.operands || 0) && pending.length; n++) take();
  // `timeout 5 -- cmd`: some getopt builds still accept `--` after DURATION.
  if (spec.operands && pending.length && top() === '--') take();
  return taken;
}

// The values a wrapper's `reads` options take in words[start, end).
function wrapperReadValues(words, start, end, spec) {
  const values = [];
  for (let k = start; k < end; k++) {
    const t = words[k].text;
    if (!/^-[^-]/.test(t)) continue;
    for (let i = 1; i < t.length; i++) {
      if (!(spec.short || '').includes(t[i])) continue;
      if (spec.reads.includes(t[i])) values.push(i + 1 < t.length ? t.slice(i + 1) : words[k + 1] ? words[k + 1].text : '');
      break;
    }
  }
  return values;
}

// Whether env's lone `-` right after `--` is read as GNU's `-i` in this pass (envDashAfterEnd).
function dashAfterEndIsOption() {
  if (!furtherReading) return false;
  envDashAfterEndSeen = true;
  return envDashAfterEnd;
}

// Pops the words in front of a command off `pending`: `VAR=val` assignments and,
// under the further reading, the reserved words in front of them and the wider
// assignment forms (`A+=b`, `a[0]=x`). The assignments go into `prefix` (#6445).
function skipShellPrefixes(pending, prefix, earlier = false) {
  if (furtherReading) pending.length -= reservedWordCount(pending);
  const assignment = furtherReading ? FURTHER_ASSIGNMENT_RE : earlier ? EARLIER_ASSIGNMENT_RE : ASSIGNMENT_RE;
  while (pending.length && assignment.test(pending[pending.length - 1].text)) prefix.push(pending.pop());
}

// How many words from the top of `pending` (the next word last) are reserved
// words a command can follow.
function reservedWordCount(pending) {
  const at = (p) => pending[pending.length - 1 - p];
  let p = 0;
  while (p < pending.length && at(p).quoted === 'none') {
    const text = at(p).text;
    if (SHELL_COMMAND_KEYWORDS.has(text)) {
      p++;
    } else if (LOOP_HEADS.has(text)) {
      const body = bareWordPosition(pending, p + 2, 'do', 'in');
      if (body === -1) break;
      p = body + 1;
    } else if (text === '[[') {
      // zsh's short form runs the word after the test: `if [[ x ]] cmd`.
      const close = bareWordPosition(pending, p + 1, ']]');
      if (close === -1) break;
      p = close + 1;
    } else {
      break;
    }
  }
  return p;
}

// Position from the top of `pending` of the first unquoted `text` from `start`,
// or -1, or -1 at a `stop` first.
function bareWordPosition(pending, start, text, stop) {
  for (let p = start; p < pending.length; p++) {
    const word = pending[pending.length - 1 - p];
    if (word.quoted !== 'none') continue;
    if (word.text === text) return p;
    if (word.text === stop) return -1;
  }
  return -1;
}

// flock's `-c STRING`, in every getopt spelling (#6565): `-c`, a cluster ending in it (`-nc`), `--command` or any
// prefix of it from `--com`, the value attached (`--command=STR`, `-cSTR`) or the next word. Options may sit before
// or after the one FILE operand; the first word after FILE that is not an option is flock's command, so a `-c`
// beyond it belongs to that command and is not read.
const FLOCK_COMMAND_RE = /^--com(?:m(?:a(?:n(?:d)?)?)?)?(?:=([\s\S]*))?$/;
const FLOCK_CLUSTER_RE = /^-[sxenuoF]*c([\s\S]*)$/;
// A value option, alone or ending a cluster (`-nw 5`): its value is the next word, not the FILE.
const FLOCK_VALUE_OPTION_RE = /^(?:-[sxenuoF]*[wE]|--(?:timeout|wait|conflict-exit-code))$/;
function flockShellScript(pending) {
  let sawFile = false;
  let ended = false;
  for (let i = pending.length - 1; i >= 0; i--) {
    const word = pending[i];
    const text = word.text;
    if (!ended && text === '--') { ended = true; continue; }
    // After `--` flock still takes an exact `-c` / `--command` right behind FILE as its shell form.
    if (ended && sawFile && (text === '-c' || text === '--command')) return pending[i - 1] || null;
    if (!ended && text.length > 1 && text.startsWith('-')) {
      const long = FLOCK_COMMAND_RE.exec(text);
      const short = long ? null : FLOCK_CLUSTER_RE.exec(text);
      if (long || short) {
        const attached = long ? long[1] : (short[1] || undefined);
        if (attached !== undefined) return { ...word, text: attached };
        return pending[i - 1] || null;
      }
      if (FLOCK_VALUE_OPTION_RE.test(text)) i--;
      continue;
    }
    if (sawFile) return null;
    sawFile = true;
  }
  return null;
}

// Command base + operands after leading `VAR=val` assignments and prefix
// wrappers with their own options (`sudo -u root`, `env -i VAR=x`,
// `timeout -s KILL 5`, `nice -n 5`, `env -S 'cmd …'`, …), or null when nothing
// but prefixes remain. Linear in the words read: a split string is pushed onto
// the pending stack rather than spliced into a copy of the list. `word` is the
// command word as written: after a split string it can be one of that string's
// words, which `words` does not hold. `flock FILE -c STRING` resolves as `sh -c STRING` (#6565).
//
// `assigns` are the prefix's `VAR=val` words, which the command and everything it runs inherit; `reads` are files a
// wrapper reads itself, whatever it runs (`sshpass -f .env`, `sshpass -f .env env`), so prefixes with reads and no
// command give an empty `base`. `earlier` reads the words as before #5492 (commandReadings): the plain reading, where
// `time` and `sudo` took no assignments and `NAME+=value` was a command, and either one where `sshpass` was no wrapper.
// The empty `assigns`, `reads` and `wrappers` most commands get, shared: one per command would cost five arrays a
// segment on every pass.
const NO_WORDS = Object.freeze([]);
const prefixAssigns = (prefix) => (prefix.length === 0 ? NO_WORDS : prefix.map((w) => w.text).filter((t) => ASSIGNMENT_RE.test(t)));
function resolveCommand(words, earlier = false) {
  const table = furtherReading ? FURTHER_WRAPPERS : WRAPPERS;
  const pending = words.slice().reverse();
  const prefix = [];
  let reads = NO_WORDS;
  let wrappers = NO_WORDS;
  const before = earlier && !furtherReading;
  skipShellPrefixes(pending, prefix, before);
  while (pending.length) {
    const written = writtenName(pending[pending.length - 1].text);
    const name = canonicalName(written);
    // `gtime` and `time.exe` are programs, so no assignment may follow them, as one may the shell's `time`.
    const spec = name === 'time' && (before || written !== name) ? TIME_WITHOUT_ASSIGNS
      : before && name === 'sudo' ? SUDO_WITHOUT_ASSIGNS : table.get(name);
    if (!spec || (earlier && name === 'sshpass')) break;
    if (wrappers === NO_WORDS) wrappers = [];
    wrappers.push(pending.pop());
    if (name === 'flock') {
      // `flock FILE -c STRING` runs STRING with `sh -c` (#6565): resolve it as that shell.
      const script = flockShellScript(pending);
      if (script) return { base: 'sh', operands: [{ ...script, text: '-c' }, script], word: 'sh', reads, assigns: prefixAssigns(prefix), wrappers };
    }
    const taken = skipWrapperArgs(pending, spec, envSReading.split, before);
    // Loops, not push(...): a spread of a command-sized array overflows the stack.
    for (const w of taken) prefix.push(w);
    if (spec.reads) {
      for (const value of wrapperReadValues(taken, 0, taken.length, spec)) {
        if (reads === NO_WORDS) reads = [];
        reads.push(value);
      }
    }
    // A `-` env still holds here (`env -- - cmd`, `env A=1 - cmd`) is the program env runs (#6749).
    if (spec.dash && pending.length && pending[pending.length - 1].text === '-') break;
    if (spec.keyword) skipShellPrefixes(pending, prefix);
  }
  if (!pending.length && reads.length === 0) return null;
  const head = pending.pop();
  return {
    base: head ? programName(head.text) : '', operands: pending.reverse(), word: head ? head.text : '', reads,
    assigns: prefixAssigns(prefix), wrappers,
  };
}

// The commands a segment's words may run: resolveCommand's, and where it read assignments after `time` or `sudo`, or
// stepped over `NAME+=value` or `sshpass` (#5492), the reading from before, first, which took that word for the command
// (`time X=1 ls .env` ran `X=1` with the operands `ls .env`), so a command blocked before is still blocked, for the same
// reason. `keepNull` keeps a null reading (nothing but prefixes) in the list; `resolved` is resolveCommand(words) when
// the caller has it already. The wrappers it stepped over are looked at too, since one may come out of an `env -S`
// string. Most segments hold no such word, and skip the second reading.
// The pipe walks resolve a stage's words again here on each visit, uncharged: one resolution is linear in the words,
// and the walks are charged per stage, so MAX_SCAN_WORK ends a walk that revisits (`echo x | bash | bash …`). Measured
// (Node 24) over 22 pipeline shapes up to 960 KB, that took 0.2 s at most, so nothing is cached.
const EARLIER_PROGRAMS = new Set(['time', 'sudo', 'sshpass']);
const APPEND_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\+=/;
const readEarlier = (w) => APPEND_ASSIGNMENT_RE.test(w.text) || EARLIER_PROGRAMS.has(commandName(w.text));
function commandReadings(words, keepNull = false, resolved = resolveCommand(words)) {
  const cmds = [resolved];
  if (words.some(readEarlier) || (resolved !== null && resolved.wrappers.some(readEarlier))) {
    const before = resolveCommand(words, true);
    if (before !== null && (cmds[0] === null || before.operands.length !== cmds[0].operands.length)) cmds.unshift(before);
  }
  return keepNull ? cmds : cmds.filter((cmd) => cmd !== null);
}

// A lowercased git key reduced to its section and name. The subsection is
// everything between the first and last dot (it may itself hold dots, as in
// `credential.https://x.com.helper`), so it collapses to `*`.
function gitConfigShape(key) {
  const first = key.indexOf('.');
  const last = key.lastIndexOf('.');
  return first === last ? key : `${key.slice(0, first)}.*${key.slice(last)}`;
}

// An alias value split into words the way git's split_cmdline (alias.c)
// does: whitespace separates, quotes group, and a backslash outside single
// quotes escapes the next character. `;`, `|` and `&` are ordinary
// characters. null for an unclosed quote or a trailing backslash, which git
// rejects without running anything.
function splitGitAlias(value) {
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < value.length; i++) {
    let c = value[i];
    if (!quote && GIT_SPACE_RE.test(c)) {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (word === null) word = '';
    if (!quote && (c === "'" || c === '"')) quote = c;
    else if (c === quote) quote = null;
    else {
      if (c === '\\' && quote !== "'") {
        if (++i === value.length) return null;
        c = value[i];
      }
      word += c;
    }
  }
  if (quote) return null;
  if (word !== null) words.push(word);
  return words;
}

const shellQuote = (word) => `'${word.replaceAll("'", "'\\''")}'`;

// The state of one Bash command's scan, threaded through the recursion and
// shared by every reading and pass over the command (see scanBashCommand).
// Each field below except `work` is set and restored around the step that
// changes it, so a reading starts from the state the one before it found:
//   gitScope         the git config in force: git exports -c values to every
//                    child git (GIT_CONFIG_PARAMETERS), so an alias or pager an
//                    outer command sets reaches the git commands its scripts
//                    and aliases run. A stack of { parent, index } layers.
//   aliasHops        plain-alias hops on the current expansion path
//   aliasExpansions  alias invocations in the current git command
//   alias            the alias key being expanded, which a work overrun names
//   shellVars        the shell variable frames in scope (see shellVarFrame)
//   work             scan work spent on the command so far, by every reading
//                    and pass (see MAX_SCAN_WORK)
//   pipeSourcesRead  the segments pipeSources has handed out (see there)
function newScanContext(work = 0) {
  return { gitScope: null, aliasHops: 0, aliasExpansions: 0, alias: null, shellVars: null, work, pipeSourcesRead: new WeakSet() };
}

// Thrown past MAX_SCAN_WORK. unfinishedBy counts it as a reading that could
// not finish and keeps the first one, which findSecretRead returns as the
// block, so it never reaches main()'s fail-open catch.
class ScanLimitError extends Error {
  constructor(code, target) {
    super(code);
    this.code = code;
    this.target = target;
  }
}

function charge(ctx, units) {
  ctx.work += units;
  if (ctx.work > workLimit) {
    throw ctx.alias === null ? new ScanLimitError('command-too-complex', '') : new ScanLimitError('alias-too-complex', ctx.alias);
  }
}

// The hit with the git step it came through added, as the hit unwinds: `via`
// travels on the hit, outermost step first, so a reading whose hit is
// dropped leaves nothing behind.
function via(label, hit) {
  return hit === null ? null : { ...hit, via: [label, ...(hit.via || [])] };
}

// One layer of config in force: its own entries, each key's values in order
// (every one is kept: a later value does not hide an earlier one from the
// scan), its url.<base>.insteadOf rewrites, and whether it sets
// remote.<name>.vcs=ext. `next` is the layer below it in the same scope.
function gitConfigIndex(entries, next) {
  const byKey = new Map();
  const rewrites = [];
  let vcsExt = false;
  for (const config of entries) {
    for (const key of config.aliasKey === null ? [config.key] : [config.key, config.aliasKey]) {
      const same = byKey.get(key);
      if (same) same.push(config);
      else byKey.set(key, [config]);
    }
    if (/^url\..*\.(?:push)?insteadof$/.test(config.key)) {
      rewrites.push([config.value, config.rawKey.slice(4, config.rawKey.lastIndexOf('.'))]);
    }
    if (config.shape === 'remote.*.vcs' && config.value.toLowerCase() === 'ext') vcsExt = true;
  }
  return { entries, byKey, rewrites, vcsExt, next };
}

function withGitConfigs(ctx, index, hops, scan) {
  const saved = [ctx.gitScope, ctx.aliasHops];
  if (index !== null) ctx.gitScope = { parent: ctx.gitScope, index, frame: ctx.shellVars };
  ctx.aliasHops = hops;
  try {
    return scan();
  } finally {
    [ctx.gitScope, ctx.aliasHops] = saved;
  }
}

// The config layers in force, innermost first, each once: a nested git
// command pushes the environment's layers again, over the ones its outer
// command already has in force.
function gitIndexesInForce(ctx) {
  const seen = new Set();
  for (let scope = ctx.gitScope; scope; scope = scope.parent) {
    for (let index = scope.index; index; index = index.next) {
      charge(ctx, 1);
      seen.add(index);
    }
  }
  return seen;
}

// Whether `layer` is `index` or a layer below it.
function gitIndexHolds(index, layer) {
  for (let at = index; at; at = at.next) if (at === layer) return true;
  return false;
}

// Every value of `key` in force, innermost first.
function gitConfigsNamed(ctx, key) {
  const found = [];
  for (const index of gitIndexesInForce(ctx)) {
    const configs = index.byKey.get(key);
    if (!configs) continue;
    charge(ctx, configs.length);
    for (let i = configs.length - 1; i >= 0; i--) found.push(configs[i]);
  }
  return found;
}

// The definitions of the alias a git command invokes: every one in force, except that one the command sets itself
// (`-c`, `--config-env`) shadows those an outer git command's own did. Git reads a command's own config after the
// GIT_CONFIG_PARAMETERS it inherits and the last value wins, so the inherited one never runs there; the command that
// set it scanned it. Within one command every definition still runs, as do those the environment sets. Only the plain
// spelling shadows: git before 2.54 reads `alias.r.command` as another alias, so an inherited `alias.r` still runs.
function invokedAliasConfigs(ctx, invoked, own, ownGlobals) {
  const all = gitConfigsNamed(ctx, invoked);
  if (!ownGlobals.some((config) => config.key === invoked && config.aliasKey === null)) return all;
  const ownConfigs = new Set(own);
  return all.filter((config) => ownConfigs.has(config) || config.source.startsWith('$'));
}

// Every url.<base>.insteadOf rewrite in force, and whether vcs=ext is.
function gitRewritesInForce(ctx) {
  const rewrites = [];
  let vcsExt = false;
  for (const index of gitIndexesInForce(ctx)) {
    charge(ctx, index.rewrites.length);
    for (const rewrite of index.rewrites) rewrites.push(rewrite);
    vcsExt = vcsExt || index.vcsExt;
  }
  return { rewrites, vcsExt };
}

// The other name git 2.54 gives an alias key, as `alias.<name>`, or null: `alias.<name>.command` defines <name>, and an
// empty subsection counts as none (`alias..<name>`; alias.c). Before 2.54 the whole text after `alias.` is the name
// (`alias.r.command` is the alias `r.command`), and the hook cannot tell which git runs, so an entry keeps both.
function gitAliasKey(key) {
  if (!key.startsWith('alias.')) return null;
  const name = key.slice('alias.'.length);
  if (name.startsWith('.') && !name.includes('.', 1)) return `alias${name}`;
  return name.endsWith('.command') && name.length > '.command'.length ? `alias.${name.slice(0, -'.command'.length)}` : null;
}

// A config entry; `rawKey` keeps its case (url.<base>.insteadOf needs the
// base). `source` is where it was set (`-c`, `--config-env`, `$VAR`).
function gitConfigEntry(source, rawKey, value, key = rawKey.toLowerCase()) {
  return { source, rawKey, key, aliasKey: gitAliasKey(key), shape: gitConfigShape(key), value };
}

// The step a config contributes to a block's resolution chain.
function configLabel(config) {
  return config.source === `$${config.rawKey}` ? config.source : `${config.source} ${config.rawKey}`;
}

function parseGitConfig(text) {
  const eq = text.indexOf('=');
  if (eq === -1) return null;
  return gitConfigEntry('-c', text.slice(0, eq), text.slice(eq + 1));
}

// Shell variables the command line sets (#5492), as a stack of frames: one
// per script (its `export` / `declare` / bare assignments, wherever they sit
// in it) and one per command prefix (`VAR=… cmd`, `env`, `sudo`). Nested
// scripts inherit them, as an exported environment is inherited. Every value
// a name is given is kept, since assignment order and subshells decide which
// one a command sees, and all of them are scanned. `vars` holds the values set
// with `=`; a name given a `+=` here also keeps every assignment to it, in
// order, in `seqs` (null when none is), for shellVarValues (#5492). `gitEnv`
// caches the frame's gitEnvIndex; `gitEnvScanned` is the scanGitInvocation memo.
function shellVarFrame(parent, assignments) {
  if (!assignments.length) return parent;
  const vars = new Map();
  let seqs = null;
  const parts = assignments.map(assignmentParts);
  const appended = new Set();
  for (const { name, append } of parts) if (append) appended.add(name);
  for (const { name, value, append } of parts) {
    if (appended.has(name)) {
      if (seqs === null) seqs = new Map();
      if (!seqs.has(name)) seqs.set(name, []);
      seqs.get(name).push({ value, append });
    }
    if (append) continue;
    if (!vars.has(name)) vars.set(name, new Set());
    vars.get(name).add(value);
  }
  return { parent, vars, seqs, gitEnv: undefined, gitEnvScanned: false };
}

// Reserved words that may open a segment ahead of a command run in the same
// shell; `{` is a word when a line continuation follows it.
const LEADING_RESERVED = new Set(['if', 'then', 'do', 'else', 'elif', 'while', 'until', '!', '{']);
// Builtin prefixes that run a builtin in the current shell, with the options
// that keep it running (`command -v` only looks the name up).
const BUILTIN_PREFIXES = new Map([['builtin', ['--']], ['command', ['-p', '--']], ['time', ['-p', '--']]]);
// zsh's precommand words that run a builtin in the current shell, with how many words each takes, itself included,
// read under the further reading (#5779): `noglob export …`, `repeat 1 export …`.
const FURTHER_BUILTIN_PREFIXES = new Map([['noglob', 1], ['nocorrect', 1], ['-', 1], ['repeat', 2]]);
// Whether a word is a prefix assignment in the current reading: `a[0]=1` is one under the further reading.
const isPrefixAssignment = (text) => (furtherReading ? FURTHER_ASSIGNMENT_RE : ASSIGNMENT_RE).test(text);

// The index of a segment's command word, past leading reserved words,
// builtin prefixes and assignment prefixes (words.length when none is left).
function assignmentSegmentStart(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (isPrefixAssignment(w) || LEADING_RESERVED.has(w)) {
      i++;
    } else if (furtherReading && FURTHER_BUILTIN_PREFIXES.has(w)) {
      i += FURTHER_BUILTIN_PREFIXES.get(w);
    } else if ((w === 'for' || w === 'select') && words[i + 2] === 'do') {
      i += 3; // `for NAME do …` without `in` puts the body in this segment
    } else if (BUILTIN_PREFIXES.has(w)) {
      const options = BUILTIN_PREFIXES.get(w);
      i++;
      while (i < words.length && options.includes(words[i])) i++;
    } else {
      break;
    }
  }
  return Math.min(i, words.length);
}

// The `NAME=value` words of a script's declaration builtins and bare
// assignment segments, and of the scripts its `eval` and `source <(…)` /
// `. <(…)` segments run in the same shell (#5492): eval's joined operands, and
// what the process substitution's echo / printf write (reconstructedProcsubs),
// read under `reading`, and under every shell reading as well when the plain
// one meets a form they are for (readsEachWay), at most MAX_NESTING_DEPTH deep.
// `source /dev/stdin` runs its segment's heredocs, here-strings and piped
// producer in the same shell too (#5492).
function scriptAssignments(tokens, reading, ctx, depth) {
  // The words of each segment whose first word can start one of the branches below; the others, most of a script,
  // are passed without a copy. tokenize numbers segments in order, so a segment's words come together.
  const bySeg = new Map();
  let seg = -1;
  let kept = null;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    // A redirect's target is a file name, not a word of the command.
    if (t.kind === 'op') {
      if (!t.dup && tokens[k + 1] && tokens[k + 1].kind === 'word' && tokens[k + 1].seg === t.seg) k++;
      continue;
    }
    if (t.kind !== 'word') continue;
    if (t.seg !== seg) {
      seg = t.seg;
      kept = mayStartAssignments(t.text) ? [] : null;
      if (kept !== null) bySeg.set(seg, kept);
    }
    if (kept !== null) kept.push(t);
  }
  // The stdin of each segment, and every word and redirect of each segment with its heredocs, as scanScript groups
  // them, for pipedScripts (#6182). Built at the first `source` of an fd path, which alone reads them.
  let stdinModel = null;
  const stdinOf = () => {
    if (stdinModel !== null) return stdinModel;
    const stdinBySeg = new Map();
    const sepAfter = new Map();
    const fullBySeg = new Map();
    const heredocsBySeg = new Map();
    const push = (map, seg, t) => {
      if (!map.has(seg)) map.set(seg, []);
      map.get(seg).push(t);
    };
    heredocBodiesBySegMap.set(fullBySeg, heredocsBySeg);
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k];
      if (t.kind === 'op' || t.kind === 'word') push(fullBySeg, t.seg, t);
      if (t.kind === 'op') {
        if (!t.dup && tokens[k + 1] && tokens[k + 1].kind === 'word' && tokens[k + 1].seg === t.seg) {
          k++;
          push(fullBySeg, t.seg, tokens[k]);
          if (t.text.endsWith('<<<')) push(stdinBySeg, t.seg, tokens[k].text);
        }
        continue;
      }
      if (t.kind === 'heredoc') {
        for (const text of heredocTexts(t)) push(stdinBySeg, t.seg, text);
        push(heredocsBySeg, t.seg, t);
      }
      if (t.kind === 'sep') sepAfter.set(t.seg, t.text);
    }
    stdinModel = { stdinBySeg, sepAfter, fullBySeg };
    return stdinModel;
  };
  const assignments = [];
  const runInShell = (script) => {
    charge(ctx, script.length);
    // A reading that finds what another did adds nothing: a `+=` taken twice would chain onto itself.
    const found = new Set();
    for (const shell of reading === false && readsEachWay(script) ? [false, ...READINGS] : [reading]) {
      let inner;
      try {
        inner = tokenizeCharged(script, shell).tokens;
      } catch (e) {
        // As in scanEachWay: a limit stops the scan, and a shell reading's bug
        // costs only that reading.
        if (shell === false || e instanceof ScanLimitError || e instanceof RangeError || e === SCAN_BUDGET_SPENT) throw e;
        if (readingBug === null) readingBug = e;
        continue;
      }
      charge(ctx, TOKEN_WORK * inner.length);
      const words = scriptAssignments(inner, shell, ctx, depth + 1);
      const key = words.join('\0');
      if (found.has(key)) continue;
      found.add(key);
      for (const w of words) assignments.push(w);
    }
  };
  for (const [seg, segTokens] of bySeg) {
    const words = segTokens.map((t) => t.text);
    const i = assignmentSegmentStart(words);
    if (i === words.length || DECLARATION_BUILTINS.has(words[i])) {
      for (const w of words) if (ASSIGNMENT_RE.test(w)) assignments.push(w);
    } else if (depth < MAX_NESTING_DEPTH && words[i] === 'eval') {
      runInShell(words.slice(words[i + 1] === '--' ? i + 2 : i + 1).join(' ')); // bash's eval takes `--`
    } else if (depth < MAX_NESTING_DEPTH && (words[i] === 'source' || words[i] === '.')) {
      for (const t of segTokens.slice(i + 1)) {
        if (t.procsub !== undefined) for (const src of reconstructedProcsubs(t.procsub, reading, ctx)) runInShell(src);
      }
      if (isFdPath(sourcedFile(words.slice(i + 1)))) {
        const { stdinBySeg, sepAfter, fullBySeg } = stdinOf();
        for (const text of stdinBySeg.get(seg) || []) runInShell(text);
        for (const src of pipedScripts(seg, fullBySeg, sepAfter, ctx)) runInShell(src);
      }
    }
  }
  return assignments;
}

// Whether a segment starting with the word `first` can reach a branch of scriptAssignments: a word
// assignmentSegmentStart passes, or one the branches test for.
function mayStartAssignments(first) {
  return isPrefixAssignment(first) || LEADING_RESERVED.has(first) || BUILTIN_PREFIXES.has(first) || first === 'for'
    || (furtherReading && FURTHER_BUILTIN_PREFIXES.has(first))
    || first === 'select' || DECLARATION_BUILTINS.has(first) || first === 'eval' || first === 'source' || first === '.';
}

// The file `source` / `.` runs: its first operand, past bash 5.3's `-p PATH` (attached or not) and an optional
// `--`; '' when there is none.
function sourcedFile(texts) {
  let at = 0;
  while (at < texts.length && texts[at].startsWith('-p')) at += texts[at] === '-p' ? 2 : 1;
  if (texts[at] === '--') at++;
  return at < texts.length ? texts[at] : '';
}

// Every value `name` is given in `frame` and the frames above it. A `+=`
// builds on the value before it (#5492), so for a name some frame appends to
// the values also take each value set, and the empty one, followed by every
// prefix of the appends after it (frames root to leaf, each in source order;
// an append before any value set in its frame, as a function body defined
// earlier is, also comes after each value), and each append on its own.
function shellVarValues(frame, name, ctx) {
  const values = new Set();
  let appended = false;
  for (let f = frame; f; f = f.parent) {
    if (f.seqs !== null && f.seqs.has(name)) appended = true;
    for (const value of f.vars.get(name) || []) {
      charge(ctx, 1);
      values.add(value);
    }
  }
  if (appended) for (const value of appendChains(frame, name, ctx)) values.add(value);
  return [...values];
}

// The names in `frame` and the frames above it that match `re`, each charged as it is compared (#5492).
function shellVarNames(frame, re, ctx) {
  const names = new Set();
  for (let f = frame; f; f = f.parent) {
    for (const name of [...f.vars.keys(), ...(f.seqs === null ? [] : f.seqs.keys())]) {
      charge(ctx, name.length + 1);
      if (re.test(name)) names.add(name);
    }
  }
  return names;
}

// The values shellVarValues adds for a name some frame appends to, each
// charged before it is built.
function appendChains(frame, name, ctx) {
  const frames = [];
  for (let f = frame; f; f = f.parent) frames.push(f);
  const seq = [];
  for (let n = frames.length - 1; n >= 0; n--) {
    const f = frames[n];
    const own = f.seqs === null ? undefined : f.seqs.get(name);
    if (own === undefined) {
      for (const value of f.vars.get(name) || []) seq.push({ value, append: false, early: false, at: seq.length });
      continue;
    }
    let set = false;
    for (const { value, append } of own) {
      seq.push({ value, append, early: append && !set, at: seq.length });
      set = set || !append;
    }
  }
  const appends = seq.filter((e) => e.append);
  const early = appends.filter((e) => e.early);
  const chains = [];
  const chain = (start, steps) => {
    let value = start;
    for (const e of steps) {
      charge(ctx, value.length + e.value.length + 1);
      value += e.value;
      chains.push(value);
    }
  };
  // The early appends (a function's body, say) run after the later ones, right
  // after the value, or right after it and before the later ones.
  const chainFrom = (start, at) => {
    charge(ctx, appends.length + early.length);
    const later = appends.filter((e) => e.at > at);
    const before = early.filter((e) => e.at < at);
    chain(start, [...later, ...before]);
    if (later.length && before.length) {
      chain(start, before);
      chain(start, [...before, ...later]);
    }
  };
  chainFrom('', -1);
  for (const e of seq) if (!e.append) chainFrom(e.value, e.at);
  for (const e of appends) {
    charge(ctx, e.value.length + 1);
    chains.push(e.value);
  }
  return chains;
}

// `--config-env=<key>=<var>`: the key ends at the last `=`, since a
// subsection may hold one and a variable name may not (git's config.c).
function gitConfigEnvEntries(spec, ctx) {
  const eq = spec.lastIndexOf('=');
  if (eq <= 0) return [];
  const entries = [];
  for (const value of shellVarValues(ctx.shellVars, spec.slice(eq + 1), ctx)) {
    charge(ctx, spec.length + value.length + GIT_ENTRY_WORK);
    entries.push(gitConfigEntry('--config-env', spec.slice(0, eq), value));
  }
  return entries;
}

// The config git takes from the environment a frame and the frames above it
// set: GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> pairs (whatever
// GIT_CONFIG_COUNT says, which may come from the inherited environment),
// GIT_CONFIG_PARAMETERS (its `'key'='value'` words, split at every `=` since
// a subsection may hold one), and the GIT_ENV_CONFIG_KEYS twins, named by
// their variable; `secretFile` is a GIT_CONFIG_FILE_VARS value naming a
// secret file. Built once per frame as a layer over its parent's (a pair may
// take its key from one frame and its value from another), so the git
// commands of a script do not each rebuild it.
function gitEnvIndex(frame, ctx) {
  if (frame === null) return null;
  if (frame.gitEnv !== undefined) return frame.gitEnv;
  const parent = gitEnvIndex(frame.parent, ctx);
  const inherited = parent === null ? null : parent.secretFile;
  const entries = [];
  const add = (source, rawKey, value, key) => {
    charge(ctx, rawKey.length + value.length + GIT_ENTRY_WORK);
    entries.push(gitConfigEntry(source, rawKey, value, key));
  };
  let secretFile = inherited;
  // A name some frame appends to (#5492) is read through shellVarValues, which
  // chains the appends, also when this frame only appends to it.
  let appends = false;
  for (let f = frame; f && !appends; f = f.parent) appends = f.seqs !== null;
  const names = frame.seqs === null ? frame.vars.keys() : new Set([...frame.vars.keys(), ...frame.seqs.keys()]);
  for (const name of names) {
    const values = appends ? shellVarValues(frame, name, ctx) : frame.vars.get(name);
    const pair = /^GIT_CONFIG_(KEY|VALUE)_(\d+)$/.exec(name);
    if (pair) {
      // This frame's keys pair with the values set here or above; its values
      // with the keys set above (the keys set here are paired already).
      const keyName = `GIT_CONFIG_KEY_${pair[2]}`;
      const own = pair[1] === 'KEY';
      const keys = own ? values : shellVarValues(frame.parent, keyName, ctx);
      const paired = own ? shellVarValues(frame, `GIT_CONFIG_VALUE_${pair[2]}`, ctx) : values;
      for (const key of keys) for (const value of paired) add(`$${keyName}`, key, value);
    } else if (name === 'GIT_CONFIG_PARAMETERS') {
      for (const parameters of values) {
        for (const word of splitGitAlias(parameters) || []) {
          for (let eq = word.indexOf('='); eq !== -1; eq = word.indexOf('=', eq + 1)) {
            charge(ctx, word.length + GIT_ENTRY_WORK);
            entries.push(gitConfigEntry(`$${name}`, word.slice(0, eq), word.slice(eq + 1)));
          }
        }
      }
    } else if (GIT_ENV_CONFIG_KEYS.has(name)) {
      for (const value of values) add(`$${name}`, name, value, GIT_ENV_CONFIG_KEYS.get(name));
    } else if (GIT_CONFIG_FILE_VARS.includes(name) && secretFile === null) {
      for (const value of values) {
        if (namesSecret(value)) {
          secretFile = { label: `$${name}`, value };
          break;
        }
      }
    }
  }
  if (entries.length === 0 && secretFile === inherited) {
    frame.gitEnv = parent;
  } else {
    frame.gitEnv = gitConfigIndex(entries, parent);
    frame.gitEnv.secretFile = secretFile;
  }
  return frame.gitEnv;
}

// The script a command-valued key runs, or null (#5045, #5492).
function gitConfigScript({ shape, value }) {
  if (GIT_COMMAND_CONFIG_KEYS.has(shape)) return value;
  if (value.startsWith('!') && (GIT_BANG_COMMAND_CONFIG_KEYS.has(shape) || GIT_CREDENTIAL_HELPER_KEYS.has(shape))) {
    return value.slice(1);
  }
  if (GIT_CREDENTIAL_HELPER_KEYS.has(shape)
    && (ABSOLUTE_PATH_RE.test(value) || SHELL_CONTROL_RE.test(value) || STORE_HELPER_RE.test(value))) {
    return value;
  }
  return null;
}

// The variables a shell reads a startup file from: bash sources $BASH_ENV before a non-interactive script, and an
// interactive `sh` (or bash in POSIX mode) sources $ENV (#6445). The shell's mode is not the guard's to know, so
// naming a protected file is enough.
const STARTUP_FILE_VARS = new Set(['BASH_ENV', 'ENV']);
// BASH_ENV is inherited, and every non-interactive bash a command starts sources it; ENV is sourced only by an
// interactive shell, so only scanShellInterpreter reads ENV in scope.
const INHERITED_STARTUP_VARS = [...STARTUP_FILE_VARS].filter((name) => name !== 'ENV');

// How a shell reads the BASH_ENV / ENV value `value`: `secret` when it names a protected file, `fd` when it may be an
// fd path (`/dev/stdin`, `${x:-/dev/fd/3}`), which sources the shell's stdin. Each default is expanded, and past a
// bound the value is a secret. Every reading of the two variables judges a value here and nowhere else (#5492).
function startupFileValueRead(value) {
  const secret = operandNamesSecret(value) || paramVariantsMatch(value, namesSecretOperand) !== null;
  // A brace group in a declaration builtin's operand makes a word each, the last one set (`export
  // BASH_ENV=/dev/fd/{100..3}`), and past #6142's budget the word stands as written, so a value holding one may be
  // an fd path whatever the group spells (`/de{v,x}/fd/{100..3}`, `/proc/self/fd/{100..3}`): it fails closed.
  const braced = value.includes('{') && (value.includes(',') || value.includes('..'));
  // A `$` the reader does not resolve (`/dev/fd/$n`, `${d}/stdin`) may make one too, so it fails closed the same way.
  const unresolved = value.includes('$');
  return { secret, fd: !secret && (isFdPath(value) || braced || unresolved || paramVariantsMatch(value, isFdPath) !== null) };
}

// The protected file a `BASH_ENV=` / `ENV=` assignment before the command names, or null. The assignment is one the
// command was resolved past (a prefix, or an `env` argument), or the command word itself where a wrapper that takes
// no assignments (`sudo BASH_ENV=./.env bash`) left it in front. null `cmd`: nothing but wrappers.
function startupFileAssignment(cmd) {
  if (cmd === null) return null;
  // A wrapper that takes no assignments leaves them in front, all of them (`sudo FOO=1 BASH_ENV=.env bash`).
  const texts = [...cmd.assigns];
  if (ASSIGNMENT_RE.test(cmd.word)) {
    texts.push(cmd.word);
    for (const w of cmd.operands) {
      if (!ASSIGNMENT_RE.test(w.text)) break;
      texts.push(w.text);
    }
  }
  return startupFileValue(texts);
}

// The value of the first `BASH_ENV=` / `ENV=` text in `texts` that names a protected file, or null. An append
// (`BASH_ENV+=.env`) is judged on its own, as the scope's appendChains judges a lone append.
function startupFileValue(texts) {
  for (const text of texts) {
    const { name, value } = assignmentParts(text);
    if (STARTUP_FILE_VARS.has(name) && startupFileValueRead(value).secret) return value;
  }
  return null;
}

function aliasLimit(config) {
  return { code: 'alias-too-complex', text: config.rawKey };
}

// Scan alias `config` run with the words `rest` after it. A `!` alias is a
// shell script; a plain alias is the git command its words (split as git
// splits them) make, scanned at the same depth (#5492) as a rescan, never as
// a new command (rescanCommand), so what the scan holds survives it. Only an `invoked`
// alias spends the expansion budget; every expansion is charged its bytes
// (quoting at most quadruples a word) before it is built.
function scanGitAlias(config, rest, depth, ctx, invoked) {
  if (invoked && ++ctx.aliasExpansions > MAX_ALIAS_EXPANSIONS) return aliasLimit(config);
  const { value } = config;
  let restBytes = 0;
  for (const word of rest) restBytes += 4 * word.length + 3;
  const saved = ctx.alias;
  ctx.alias = config.rawKey;
  try {
    charge(ctx, value.length + restBytes + GIT_SCRIPT_WORK);
    const label = `alias ${config.rawKey.slice('alias.'.length)}`;
    if (value.startsWith('!')) {
      return via(label, withGitConfigs(ctx, null, 0,
        () => findSecretRead([value.slice(1), ...rest.map(shellQuote)].join(' '), depth + 1, ctx)));
    }
    const words = splitGitAlias(value);
    if (!words) return null;
    if (ctx.aliasHops >= MAX_ALIAS_HOPS) return aliasLimit(config);
    return via(label, withGitConfigs(ctx, null, ctx.aliasHops + 1,
      () => rescanCommand(['git', ...words, ...rest].map(shellQuote).join(' '), depth, ctx)));
  } finally {
    ctx.alias = saved;
  }
}

// The values `args` gives the options in `specs` (see GIT_COMMAND_OPTIONS),
// as [spec, value] pairs; a bare optional value is null. git permutes
// options, and an option's value may be `--` itself (`-X -- -x <cmd>`), so
// every word is walked: a word after a real `--` only over-scans.
function gitOptionValues(specs, args) {
  const found = [];
  const getopt = specs.some((spec) => spec.getopt);
  for (let k = 0; k < args.length; k++) {
    const t = args[k];
    if (t === '--') continue;
    const long = t.startsWith('--') ? t.slice(2) : getopt && /^[-+][^-]./.test(t) ? t.slice(1) : null;
    if (long !== null) {
      const eq = long.indexOf('=');
      const name = getopt ? (eq === -1 ? long : long.slice(0, eq)).toLowerCase() : eq === -1 ? long : long.slice(0, eq);
      const min = (s) => (eq !== -1 && s.attachedMin) || s.min || 1;
      const spec = specs.find((s) => s.long && name.length >= min(s) && s.long.startsWith(name));
      if (!spec) continue;
      if (eq !== -1) found.push([spec, long.slice(eq + 1)]);
      else if (spec.optional) found.push([spec, null]);
      else if (k + 1 < args.length) found.push([spec, args[++k]]);
      continue;
    }
    if (!/^-[^-]/.test(t)) continue;
    for (let i = 1; i < t.length; i++) {
      const spec = specs.find((s) => s.short === t[i]);
      if (!spec) continue;
      if (i + 1 < t.length) found.push([spec, t.slice(i + 1)]);
      else if (spec.optional) found.push([spec, null]);
      else if (k + 1 < args.length) found.push([spec, args[++k]]);
      break;
    }
  }
  return found;
}

// The pagers a bare `git grep -O` may run: pager.grep unless it is a boolean,
// and core.pager, under which GIT_ENV_CONFIG_KEYS also files a GIT_PAGER or
// PAGER the command line sets. All are scanned, whichever git would pick. It
// runs with no terminal, unlike paging.
function gitGrepPagers(ctx) {
  return [...gitConfigsNamed(ctx, 'pager.grep').filter((config) => !GIT_BOOLEAN_RE.test(config.value)),
    ...gitConfigsNamed(ctx, 'core.pager')];
}

// Pager keys run with no terminal, so their value is not a file git quotes.
const isGitPagerKey = (key) => key === 'core.pager' || key.startsWith('pager.');

// Scripts a subcommand runs from its trailing words, as [label, script]
// pairs, rebuilt the way git runs them: `submodule foreach` as
// `sh -c '<first> "$@"'`, `bisect run` as its words single-quoted under
// `sh -c`, `bisect view` / `visualize` as its words when the first is `tig` or
// starts with `git` and as a git command line otherwise, `for-each-repo` as a nested git command line, `remote-ext` as an
// ext:: command.
function gitTrailingScripts(sub, args) {
  if (sub === 'submodule' || sub === 'submodule--helper') {
    let k = 0;
    while (k < args.length && args[k].startsWith('-')) k++;
    if (args[k] !== 'foreach') return [];
    for (k++; k < args.length && args[k].startsWith('-'); k++) {
      if (args[k] === '--') {
        k++;
        break;
      }
    }
    return k < args.length ? [[`${sub} foreach`, [args[k], ...args.slice(k + 1).map(shellQuote)].join(' ')]] : [];
  }
  if (sub === 'bisect' && args[0] === 'run') return [['bisect run', args.slice(1).map(shellQuote).join(' ')]];
  // Words that start with an option are `git log`'s, which runs none of them.
  if (sub === 'bisect' && (args[0] === 'view' || args[0] === 'visualize') && args.length > 1 && !args[1].startsWith('-')) {
    const words = args.slice(1);
    if (words[0] !== 'tig' && !words[0].startsWith('git')) words.unshift('git');
    return [[`bisect ${args[0]}`, words.map(shellQuote).join(' ')]];
  }
  if (sub === 'for-each-repo') {
    let k = 0;
    // git takes any prefix of `--config` (`--conf x.repos`). Its value names the variable listing the repositories
    // and sets nothing, so it is not scanned: git refuses a `key=value` there as an invalid key.
    while (k < args.length && args[k].startsWith('-')) {
      const option = args[k++];
      if (option === '--') break;
      if (option.length > 2 && '--config'.startsWith(option)) k++;
    }
    return [[sub, ['git', ...args.slice(k)].map(shellQuote).join(' ')]];
  }
  if (sub === 'remote-ext' && args.length > 1) return [[sub, extCommand(args[1])]];
  return [];
}

// git-remote-ext's command (builtin/remote-ext.c): words split on a space,
// `% ` is a space and `%%` a percent inside a word, and `%G…` / `%V…` words
// are the helper's own. The words are exec'd, not run through a shell.
function extCommand(spec) {
  const argv = [];
  let word = '';
  let raw = '';
  for (let i = 0; i <= spec.length; i++) {
    if (i === spec.length || spec[i] === ' ') {
      if (!/^%[GV]/.test(raw)) argv.push(word);
      word = '';
      raw = '';
    } else if (spec[i] === '%' && (spec[i + 1] === ' ' || spec[i + 1] === '%')) {
      word += spec[++i];
      raw += `%${spec[i]}`;
    } else {
      word += spec[i];
      raw += spec[i];
    }
  }
  return argv.map(shellQuote).join(' ');
}

// A script git runs, scanned one level down.
function scanGitScript(script, label, depth, ctx) {
  if (!script) return null;
  charge(ctx, GIT_SCRIPT_WORK);
  return via(label, findSecretRead(script, depth + 1, ctx));
}

// The commands ext:: URLs run: in any subcommand word (after an option's
// `=`) or config value, after the url.<base>.insteadOf rewrites in force;
// with remote.<name>.vcs=ext in force a plain URL is an ext command too.
function scanGitExtUrls(urls, { rewrites, vcsExt }, depth, ctx) {
  // Decoding walks the whole URL, and a decoded command may be empty (only
  // the helper's own %G / %V words), which scans nothing, so the decode is
  // charged first.
  const scan = (candidate) => {
    const ext = /^ext::/i.test(candidate);
    if (!ext && !vcsExt) return null;
    charge(ctx, candidate.length + 1);
    return scanGitScript(extCommand(ext ? candidate.slice(5) : candidate), 'ext::', depth, ctx);
  };
  for (const url of urls) {
    let hit = scan(url);
    if (hit !== null) return hit;
    for (const [prefix, base] of rewrites) {
      charge(ctx, Math.min(prefix.length, url.length) + 1);
      if (!prefix || !url.startsWith(prefix)) continue;
      charge(ctx, base.length + url.length - prefix.length);
      hit = scan(base + url.slice(prefix.length));
      if (hit !== null) return hit;
    }
  }
  return null;
}

// The scripts of command-valued configs, and a config value naming a secret
// file, which git may quote in an error (a pager's value is not one: with no
// terminal git only execs it).
function scanGitConfigValues(configs, depth, ctx) {
  for (const config of configs) {
    charge(ctx, config.value.length + GIT_ENTRY_WORK);
    if (config.key.startsWith('alias.')) continue;
    const script = gitConfigScript(config);
    const hit = script === null ? null : scanGitScript(script, configLabel(config), depth, ctx);
    if (hit !== null) return hit;
    if (!isGitPagerKey(config.key) && namesSecret(config.value)) return via(configLabel(config), secretRead(config.value));
  }
  return null;
}

// Another alias or script may run any alias defined here, so every
// definition but the invoked one is scanned on its own as well.
function scanGitAliasDefinitions(configs, invoked, depth, ctx) {
  for (const config of configs) {
    if (!config.key.startsWith('alias.')) continue;
    if (invoked !== null && (config.key === invoked || config.aliasKey === invoked)) continue;
    const hit = scanGitAlias(config, [], depth, ctx, false);
    if (hit !== null) return hit;
  }
  return null;
}

// The same read on the words of a segment as written: the assignments that open it past reserved words
// (`then BASH_ENV=.env bash`, `! BASH_ENV=.env bash`), a segment that is only assignments (`BASH_ENV=.env; bash`),
// and those a declaration builtin sets (`export BASH_ENV=.env`, `declare -x ENV=.env`).
function startupFileInWords(words) {
  let k = 0;
  while (k < words.length && (LEADING_RESERVED.has(words[k].text) || SEGMENT_LEADING_RESERVED.has(words[k].text) || words[k].text === 'builtin' || words[k].text === 'command')) k++;
  const texts = [];
  while (k < words.length && isPrefixAssignment(words[k].text)) texts.push(words[k++].text);
  if (k < words.length && DECLARATION_BUILTINS.has(words[k].text)) {
    for (const w of words.slice(k + 1)) if (ASSIGNMENT_RE.test(w.text)) texts.push(w.text);
  }
  return startupFileValue(texts);
}

/**
 * Scan a git command line for commands git runs (#5045, #5492): the scripts
 * of the command-valued -c keys (global or `clone -c`), a -c value naming a
 * secret file (git may quote it in an error), the alias the subcommand
 * invokes with the words after it and every other alias defined there, the
 * options and trailing words the subcommand runs, and ext:: URLs. Config
 * set in the environment the command line sets (GIT_CONFIG_*,
 * --config-env, the GIT_EDITOR-style twins) counts like -c, and -c values
 * stay in force for nested git commands, as git exports them. This
 * deliberately does not resolve config files, environment values the
 * command line does not set, program-path keys, or keys outside those sets:
 * documented gaps, not a promise of complete Git config analysis.
 */
function scanGitInvocation(operands, depth, ctx) {
  charge(ctx, GIT_COMMAND_WORK + operands.length);
  // The alias budget is per git command, however it is reached; a nested git
  // inside an alias or a script shares its outer command's budget.
  if (ctx.aliasHops === 0 && ctx.gitScope === null) ctx.aliasExpansions = 0;
  const { sub, configs: globals } = walkGitGlobals(operands);
  const name = sub === -1 ? null : operands[sub].text;
  const rest = sub === -1 ? [] : operands.slice(sub + 1).map((w) => w.text);
  // Case-folded, as a case-insensitive filesystem finds git-<name> (the
  // #4856 pathspec exemption stays case-sensitive: both fail closed).
  const command = name && name.toLowerCase();
  const options = gitOptionValues(GIT_COMMAND_OPTIONS.get(command) || [], rest);
  const envIndex = gitEnvIndex(ctx.shellVars, ctx);
  if (envIndex !== null && envIndex.secretFile !== null) return via(envIndex.secretFile.label, secretRead(envIndex.secretFile.value));
  const own = [];
  const addOwn = (entry) => {
    if (entry !== null) own.push(entry);
  };
  for (const config of globals) {
    if (typeof config === 'string') addOwn(parseGitConfig(config));
    else for (const entry of gitConfigEnvEntries(config.configEnv, ctx)) own.push(entry);
  }
  // Only the global entries are applied before git resolves an alias, so only they may shadow one (below).
  const ownGlobals = [...own];
  for (const [spec, value] of options) if (spec.config) addOwn(parseGitConfig(value));
  // The environment's config comes in at the command the line runs. A
  // plain-alias hop re-enters with it already in force, so it comes in again
  // only when the hop sets config of its own.
  const env = ctx.aliasHops === 0 || own.length ? envIndex : null;
  // A frame's environment config scans the same way at every depth-0 git
  // command that sets no config of its own and runs inside no other, so it is
  // scanned once per frame there (a prefix assignment makes a new frame).
  const frame = ctx.shellVars;
  const memo = env !== null && depth === 0 && ctx.gitScope === null && own.length === 0;
  const invoked = name === null ? null : `alias.${name.toLowerCase()}`;
  // A git command an alias or script runs, with no config of its own and no
  // new shell variables, sees exactly what the git command around it scanned:
  // the innermost scope holds this environment under this frame. Anything
  // new (its own -c, a variable a rewrite, vcs=ext or --config-env reads)
  // rescans the whole environment under it.
  const inherited = env !== null && own.length === 0 && ctx.gitScope !== null
    && ctx.gitScope.frame === frame && gitIndexHolds(ctx.gitScope.index, env);
  const index = own.length ? gitConfigIndex(own, env) : inherited ? null : env;
  return withGitConfigs(ctx, index, ctx.aliasHops, () => {
    if (env !== null && !inherited && !(memo && frame.gitEnvScanned)) {
      const inForce = gitRewritesInForce(ctx);
      // The invoked alias is scanned below with the words after it, as with
      // -c, so it is not scanned here as a definition too; a frame that skipped
      // it is not marked scanned, since a later command may not invoke it.
      let skipped = false;
      for (let layer = env; layer; layer = layer.next) {
        if (invoked !== null && layer.byKey.has(invoked)) skipped = true;
        const hit = scanGitConfigValues(layer.entries, depth, ctx)
          ?? scanGitAliasDefinitions(layer.entries, invoked, depth, ctx)
          ?? scanGitExtUrls(layer.entries.map((config) => config.value), inForce, depth, ctx);
        if (hit !== null) return hit;
      }
      if (memo && !skipped) frame.gitEnvScanned = true;
    }
    let hit = scanGitConfigValues(own, depth, ctx);
    if (hit !== null) return hit;
    // Every definition of the invoked alias in force runs with the words
    // after it: a variable may hold several values, and only one of them wins.
    for (const alias of invoked === null ? [] : invokedAliasConfigs(ctx, invoked, own, ownGlobals)) {
      hit = scanGitAlias(alias, rest, depth, ctx, true);
      if (hit !== null) return hit;
    }
    hit = scanGitAliasDefinitions(own, invoked, depth, ctx);
    if (hit !== null) return hit;
    let bare = null;
    for (const [spec, value] of options) {
      if (spec.config) continue;
      if (spec.optional && value === null) bare = spec;
      else if ((hit = scanGitScript(value, `${command} --${spec.long}`, depth, ctx)) !== null) return hit;
    }
    // A bare `grep -O` runs the pagers in force, however many times it is given.
    for (const pager of bare === null ? [] : gitGrepPagers(ctx)) {
      hit = via(`${command} --${bare.long}`, scanGitScript(pager.value, configLabel(pager), depth, ctx));
      if (hit !== null) return hit;
    }
    for (const [label, script] of gitTrailingScripts(command, rest)) {
      hit = scanGitScript(script, label, depth, ctx);
      if (hit !== null) return hit;
    }
    const inForce = gitRewritesInForce(ctx);
    const urls = [];
    for (const w of rest) urls.push(w.startsWith('-') && w.includes('=') ? w.slice(w.indexOf('=') + 1) : w);
    for (const config of own) urls.push(config.value);
    for (const [, base] of inForce.rewrites) urls.push(base);
    return scanGitExtUrls(urls, inForce, depth, ctx);
  });
}

// The commands an ssh client's `-o` options run locally (#5492): the value
// after `-o` (attached, or the next word, also at the end of a bundle), as
// `Keyword=value` or `Keyword value`; [label, script] pairs. `base` is the
// client, whose own options decide which letters take a value.
function sshOptionScripts(base, operands) {
  const valueFlags = SSH_CLIENT_VALUE_FLAGS.get(base);
  const scripts = [];
  for (let k = 0; k < operands.length; k++) {
    const t = operands[k].text;
    if (t === '--') break;
    if (!/^-[A-Za-z0-9]/.test(t)) continue;
    for (let i = 1; i < t.length; i++) {
      if (!valueFlags.includes(t[i])) continue;
      const value = i + 1 < t.length ? t.slice(i + 1) : operands[++k] && operands[k].text;
      const m = t[i] === 'o' && typeof value === 'string' && SSH_OPTION_RE.exec(value);
      if (m && SSH_LOCAL_COMMAND_OPTIONS.has(m[1].toLowerCase())) scripts.push([`-o ${m[1]}`, m[2]]);
      break;
    }
  }
  return scripts;
}

// Operand indices the segment's command consumes as a NAME, never as
// CONTENTS (#4639, #4856). Only these positions skip the operand check;
// every other operand is still checked, so a carve-out cannot launder a read
// elsewhere in the segment.
function nameOnlyOperandIndices(base, operands) {
  if (CONTAINER_RUNTIMES.has(base)) return envFileValueIndices(operands);
  if (base === 'git') return gitPathspecIndices(operands);
  if (base === 'cp' || base === 'mv') return copyDestinationIndices(operands);
  if (SEARCH_TOOLS.has(base)) {
    if (noSearchCarveOut) return new Set();
    const exempt = searchOperandIndices(SEARCH_TOOLS.get(base), operands);
    return expansionMayShift(operands, exempt) ? new Set() : exempt;
  }
  // No `xargs` entry (#6282): the words xargs adds from stdin or an arg file can be
  // options (`-e KEY`, or `-f` through a replace string), which change what every
  // other word of a search tool is, so nothing a search tool run by xargs takes is exempt.
  return new Set();
}

// #6282: a word the shell expands into other words withdraws the search carve-out. An unquoted glob, brace or
// tilde that leads a word can become an option (`grep .env *` with a file named `-eKEY`, `{-e,KEY}`, `~` with
// HOME=-eKEY), and one at or before an exempt word can add or remove words ahead of it, so the exempt index is no
// longer the pattern or exclusion value the tool reads (`grep --label .* .env`). A glob after every exempt word
// (`grep .env docs/*.md`) only adds files.
// `~/…` is HOME's, which only a command that sets HOME can make an option (homeMaySet); a glob or brace after the
// `=` of an attached option (`--exclude-dir=node*`) expands only to more options of that kind.
const LEAD_EXPANSION_RE = /^[*?[~]/;
const ATTACHED_OPTION_RE = /^-[^=*?[{]*=/;
function expansionMayShift(operands, exempt) {
  let last = -1;
  for (const k of exempt) if (k > last) last = k;
  const leads = (w) => (LEAD_EXPANSION_RE.test(w.text) && !(w.text.startsWith('~/') && !homeMaySet))
    || (w.text.startsWith('{') && w.globUnquoted);
  return operands.some((w, k) => (w.leadUnquoted && leads(w))
    || (k <= last && (valuesMayShift(w) || (w.globUnquoted && !ATTACHED_OPTION_RE.test(w.text)))));
}

// #5884: grep-family, ripgrep and jq command lines. Their pattern or program
// (the first positional when no option supplied one), and the value of an
// exclusion option, are a regular expression, code, or a name to skip, never a
// file the command opens. Each spec is the command's own option vocabulary
// (grep(1) GNU and BSD, rg(1), jq(1)): an option in none of its sets withdraws
// the whole carve-out for the segment, because an unknown option may take a
// value, and an option value mistaken for the pattern would turn the real
// pattern, or a file, into the exempt operand.
//   noShort / valueShort / patternShort: short option letters without a value,
//     with a value, and with a value that IS the pattern or program (`-e`, `-f`).
//   nameShort: short letters whose value is a name to skip (`rg -g`).
//   noLong / valueLong (name -> operand count) / patternLong / nameLong: the
//     same for long options; optionalLong may carry `=value` or none.
//   digits: grep's `-NUM` context count may be bundled in a short cluster.
// A pattern FILE (`-f`, `--file`, `--from-file`) is read by the command, so its
// value is never exempt: it is classified as an ordinary operand.
const GREP_SPEC = {
  noShort: new Set('EFGPiyvwxcLloqsbHhnTZzaIrRUuVOpS'),
  // `-C` / `--context` are not listed: BSD grep (macOS) takes an OPTIONAL
  // number, so `grep -C 3 .env` there reads `.env` with pattern `3`, and a
  // required-value reading would exempt `.env` as the pattern.
  valueShort: new Set('mABdD'),
  patternShort: new Set('ef'),
  nameShort: new Set(),
  noLong: new Set([
    'extended-regexp', 'fixed-strings', 'basic-regexp', 'perl-regexp', 'ignore-case', 'no-ignore-case',
    'invert-match', 'word-regexp', 'line-regexp', 'count', 'files-without-match', 'files-with-matches',
    'only-matching', 'quiet', 'silent', 'no-messages', 'byte-offset', 'with-filename', 'no-filename',
    'initial-tab', 'null', 'null-data', 'text', 'recursive', 'dereference-recursive', 'line-number',
    'line-buffered', 'unix-byte-offsets', 'no-group-separator', 'help', 'version', 'binary', 'mmap',
  ]),
  valueLong: new Map([
    ['max-count', 1], ['after-context', 1], ['before-context', 1], ['devices', 1],
    ['directories', 1], ['binary-files', 1], ['label', 1], ['group-separator', 1],
    // `--include` selects the files to search, so `--include=.env` READS `.env`:
    // its value stays an ordinary operand, like `--exclude-from`.
    ['exclude-from', 1], ['include-dir', 1], ['include', 1],
  ]),
  optionalLong: new Set(['color', 'colour']),
  patternLong: new Set(['regexp', 'file']),
  nameLong: new Set(['exclude', 'exclude-dir']),
  negatedLong: new Set(),
  digits: true,
};
const RG_SPEC = {
  noShort: new Set('iSsnNlcowxvuUFHIPzabqp0.'),
  valueShort: new Set('mABCjMrtTEd'),
  patternShort: new Set('ef'),
  // `-g` / `--glob` / `--iglob` take a glob that SELECTS files unless it starts
  // with `!`, so only a negated value is a name to skip (`rg -g .env` reads it).
  nameShort: new Set('g'),
  noLong: new Set([
    'ignore-case', 'case-sensitive', 'smart-case', 'line-number', 'no-line-number', 'files-with-matches',
    'files-without-match', 'count', 'only-matching', 'word-regexp', 'line-regexp', 'invert-match',
    'fixed-strings', 'hidden', 'no-ignore', 'unrestricted', 'text', 'binary', 'multiline', 'heading',
    'no-heading', 'with-filename', 'no-filename', 'column', 'json', 'no-messages', 'quiet', 'stats',
    'vimgrep', 'null', 'follow', 'pcre2', 'pretty', 'trim', 'help', 'version', 'no-config',
  ]),
  valueLong: new Map([
    ['max-count', 1], ['after-context', 1], ['before-context', 1], ['context', 1], ['threads', 1],
    ['max-columns', 1], ['replace', 1], ['type', 1], ['type-not', 1], ['encoding', 1], ['max-depth', 1],
    ['sort', 1], ['sortr', 1], ['colors', 1], ['path-separator', 1], ['ignore-file', 1], ['pre', 1],
  ]),
  optionalLong: new Set(['color']),
  patternLong: new Set(['regexp', 'file']),
  nameLong: new Set(),
  negatedLong: new Set(['glob', 'iglob']),
  digits: false,
};
const JQ_SPEC = {
  noShort: new Set('nrjascCMSeRhV'),
  valueShort: new Set('L'),
  patternShort: new Set('f'),
  nameShort: new Set(),
  noLong: new Set([
    'null-input', 'raw-input', 'slurp', 'compact-output', 'raw-output', 'join-output', 'ascii-output',
    'color-output', 'monochrome-output', 'sort-keys', 'tab', 'exit-status', 'seq', 'stream',
    'stream-errors', 'unbuffered', 'binary', 'args', 'jsonargs', 'help', 'version', 'raw-output0',
  ]),
  // `--arg NAME VALUE` takes two operands; `--slurpfile` / `--rawfile` read the
  // file named by the second, which stays an ordinary operand.
  valueLong: new Map([
    ['indent', 1], ['library-path', 1], ['arg', 2], ['argjson', 2], ['slurpfile', 2], ['rawfile', 2],
  ]),
  optionalLong: new Set(),
  patternLong: new Set(['from-file']),
  nameLong: new Set(),
  negatedLong: new Set(),
  digits: false,
};
const SEARCH_TOOLS = new Map([
  ['grep', GREP_SPEC], ['egrep', GREP_SPEC], ['fgrep', GREP_SPEC], ['rg', RG_SPEC], ['jq', JQ_SPEC],
]);

// The operand indices that are a pattern, program or exclusion value; the empty
// set when any option is outside the spec (see above). A separate exclusion value
// after the first positional is not exempt (#6282): under POSIXLY_CORRECT, which
// the agent's environment may export, parsing stops at that positional, so
// `grep -n KEY . --exclude .env` reads `.env`; `--exclude=.env` is a file named so.
function searchOperandIndices(spec, operands) {
  const exempt = new Set();
  let patternSupplied = false;
  let firstPositional = -1;
  let endOfOptions = false;
  for (let k = 0; k < operands.length; k++) {
    const t = operands[k].text;
    if (endOfOptions || !t.startsWith('-') || t === '-') {
      if (firstPositional === -1) firstPositional = k;
    } else if (t === '--') {
      endOfOptions = true;
    } else if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
      if (spec.nameLong.has(name)) {
        exempt.add(k);
        if (eq === -1) {
          if (k + 1 >= operands.length) return new Set();
          k++;
          if (firstPositional === -1) exempt.add(k);
        }
      } else if (spec.negatedLong.has(name)) {
        // Exempt only a negated glob; a selecting glob is read like a file operand.
        if (eq !== -1) {
          if (t.startsWith('!', eq + 1)) exempt.add(k);
        } else {
          if (k + 1 >= operands.length) return new Set();
          if (operands[k + 1].text.startsWith('!') && firstPositional === -1) exempt.add(k + 1);
          k++;
        }
      } else if (spec.patternLong.has(name)) {
        patternSupplied = true;
        if (eq === -1) k++;
      } else if (spec.valueLong.has(name)) {
        if (eq === -1) k += spec.valueLong.get(name);
      } else if (spec.optionalLong.has(name) || (eq === -1 && spec.noLong.has(name))) {
        // no operand of its own
      } else {
        return new Set();
      }
    } else {
      for (let i = 1; i < t.length; i++) {
        const ch = t[i];
        if (spec.noShort.has(ch) || (spec.digits && /[0-9]/.test(ch))) continue;
        const known = spec.valueShort.has(ch) || spec.patternShort.has(ch) || spec.nameShort.has(ch);
        if (!known) return new Set();
        if (spec.patternShort.has(ch)) patternSupplied = true;
        const attached = i + 1 < t.length;
        if (spec.nameShort.has(ch)) {
          if (attached) {
            if (t.startsWith('!', i + 1)) exempt.add(k);
          } else if (k + 1 < operands.length) {
            if (operands[k + 1].text.startsWith('!') && firstPositional === -1) exempt.add(k + 1);
            k++;
          } else {
            return new Set();
          }
        } else if (!attached) {
          k++;
        }
        break;
      }
    }
    if (k >= operands.length) return new Set(); // an option ran off the end of the words
  }
  if (!patternSupplied && firstPositional !== -1) exempt.add(firstPositional);
  return exempt;
}

// `xargs <sub-command words>`: the word index of the sub-command, or -1.
// `argFile` is the file `-a`/`--arg-file` reads the words from instead of
// stdin (`''` when none follows), else null. `replaceStr` is
// xargs's replace string, or null without one: `-I STR`, `-i[STR]`,
// `--replace[=STR]` (`{}` without a value) and BSD `-J STR`, in a cluster
// (`-tI{}`) or under any prefix of `--replace` too; the last one given wins.
// `delimiter` is the `-d`/`--delimiter` value as written, `\0` for `-0`/`--null`,
// else null.
function xargsSubCommand(operands) {
  let argFile = null;
  let replaceStr = null;
  let delimiter = null;
  for (let m = 0; m < operands.length; m++) {
    const t = operands[m].text;
    if (t === '--') return { subIdx: m + 1 < operands.length ? m + 1 : -1, argFile, replaceStr, delimiter };
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = t.slice(2, eq === -1 ? undefined : eq);
      const matches = [...XARGS_LONG_OPTIONS.keys()].filter((long) => long.startsWith(name));
      const long = XARGS_LONG_OPTIONS.has(name) ? name : matches.length === 1 ? matches[0] : null;
      if (long === 'arg-file') argFile = eq === -1 ? (operands[m + 1] || { text: '' }).text : t.slice(eq + 1);
      if (long === 'replace') replaceStr = (eq === -1 ? '' : t.slice(eq + 1)) || '{}';
      if (long === 'delimiter') delimiter = eq === -1 ? (operands[m + 1] || { text: '' }).text : t.slice(eq + 1);
      if (long === 'null') delimiter = '\\0';
      if (eq === -1 && XARGS_LONG_OPTIONS.get(long) === 'value') m++;
      continue;
    }
    if (t.length > 1 && t.startsWith('-')) {
      for (let i = 1; i < t.length; i++) {
        if (t[i] === 'i') replaceStr = t.slice(i + 1) || '{}';
        if (t[i] === '0') delimiter = '\\0';
        if (XARGS_SHORT_OPTIONAL.includes(t[i])) break;
        if (!XARGS_SHORT_VALUE.includes(t[i])) continue;
        // The value is the rest of the word, else the next word, which a trailing `-I` lacks.
        const value = i < t.length - 1 ? t.slice(i + 1) : m + 1 < operands.length ? operands[m + 1].text : null;
        if (t[i] === 'I' || t[i] === 'J') replaceStr = value;
        if (t[i] === 'a') argFile = value === null ? '' : value;
        if (t[i] === 'd') delimiter = value === null ? '' : value;
        if (i === t.length - 1) m++;
        break;
      }
      continue;
    }
    return { subIdx: m, argFile, replaceStr, delimiter };
  }
  return { subIdx: -1, argFile, replaceStr, delimiter };
}

// #4639: the `--env-file` word, plus the next operand for the bare flag
// (`--env-file=<value>` is a single word).
function envFileValueIndices(operands) {
  const exempt = new Set();
  for (let k = 0; k < operands.length; k++) {
    if (!ENV_FILE_FLAG_RE.test(operands[k].text)) continue;
    exempt.add(k);
    if (!operands[k].text.includes('=')) exempt.add(++k);
  }
  return exempt;
}

// True when `text` is a listed long option, or a short cluster (`-co`) whose
// every letter is listed. `--opt=value`, an abbreviation, or a cluster
// holding a value option (`-ciX`) is not.
function isListedFlag(text, flags) {
  if (text.startsWith('--')) return flags.has(text);
  return /^-[A-Za-z]+$/.test(text) && [...text.slice(1)].every((ch) => flags.has(`-${ch}`));
}

// Walks git's global options (see GIT_GLOBAL_VALUE_OPTIONS). `sub` is the
// subcommand's index, or -1 when an unlisted option (or the end of the words)
// comes first; `configs` holds every `-c` value and `--config-env` spec
// seen on the way, in order, as git applies them (a spec as
// `{ configEnv }`). Past an unlisted option the subcommand cannot be located,
// so `configs` conservatively takes the word after every later `-c` /
// `--config-env` as well: a read still needs a command-valued key, so a
// harmless value stays allowed.
function walkGitGlobals(operands) {
  const configs = [];
  const collect = (option, value) => {
    if (option === '-c') configs.push(value);
    else if (option === '--config-env') configs.push({ configEnv: value });
  };
  for (let k = 0; k < operands.length; k++) {
    const t = operands[k].text;
    if (!t.startsWith('-')) return { sub: k, configs };
    if (GIT_GLOBAL_VALUE_OPTIONS.has(t)) {
      if (k + 1 < operands.length) collect(t, operands[k + 1].text);
      k++;
      continue;
    }
    if (GIT_GLOBAL_FLAGS.has(t)) continue;
    const eq = t.indexOf('=');
    if (t.startsWith('--') && eq !== -1 && GIT_GLOBAL_EQUALS_FORM_OPTIONS.has(t.slice(0, eq))) {
      collect(t.slice(0, eq), t.slice(eq + 1));
      continue;
    }
    for (let j = k + 1; j < operands.length; j++) {
      const w = operands[j].text;
      if ((w === '-c' || w === '--config-env') && j + 1 < operands.length) collect(w, operands[++j].text);
      else if (w.startsWith('--config-env=')) collect('--config-env', w.slice('--config-env='.length));
    }
    return { sub: -1, configs };
  }
  return { sub: -1, configs };
}

// #4856: the pathspec operands of a GIT_PATHSPEC_SUBCOMMANDS invocation. git
// permutes options, so one may follow a pathspec; after `--` every word is a
// pathspec. The subcommand is matched case-sensitively, as git looks it up.
function gitPathspecIndices(operands) {
  const { sub } = walkGitGlobals(operands);
  const spec = sub === -1 ? undefined : GIT_PATHSPEC_SUBCOMMANDS.get(operands[sub].text);
  if (!spec) return new Set();
  const pathspecs = new Set();
  let required = spec.requires === undefined;
  let endOfOptions = false;
  for (let k = sub + 1; k < operands.length; k++) {
    const t = operands[k].text;
    if (endOfOptions || !t.startsWith('-') || t === '-') pathspecs.add(k);
    else if (t === '--') endOfOptions = true;
    else if (!isListedFlag(t, spec.flags)) return new Set();
    else if (t === spec.requires) required = true;
  }
  return required ? pathspecs : new Set();
}

// #4856: the destination of a one-source `cp`/`mv` (see COPY_NAME_ONLY_FLAGS).
function copyDestinationIndices(operands) {
  const positional = [];
  let endOfOptions = false;
  for (let k = 0; k < operands.length; k++) {
    const t = operands[k].text;
    if (endOfOptions || !t.startsWith('-') || t === '-') positional.push(k);
    else if (positional.length) return new Set(); // an option or `--` after an operand
    else if (t === '--') endOfOptions = true;
    else if (!isListedFlag(t, COPY_NAME_ONLY_FLAGS)) return new Set();
  }
  return positional.length === 2 ? new Set([positional[1]]) : new Set();
}

// The statically-knowable stdin a segment writes, as the scripts it may
// amount to, each scanned on its own: `echo`/`printf` operands joined by a
// space (for `echo`, leading `-neE` flags dropped), as before. A printf may
// write more than that reading shows (#5492), so these are added beside it,
// never in its place, and a command the space-joined reading blocked stays
// blocked: for a `%s\n` or `%s\\n` format, its arguments a line each; for a
// `%s`, `%s\n` or `%s\\n` format, its arguments run together (`%s` prints
// them so); and for a format with no `%`, the format with its escapes read
// (`printf 'cat\40.env'`), a NUL as a space since xargs -0 splits on it.
// Beside those (#5492): what printf writes, as printfOutput reads it, and for
// an echo holding a backslash, what it writes with its escapes read (`echo -e`,
// and dash's and zsh's echo, which read them unasked), each NUL as a space. Any
// other source (`cat gen.sh | bash`, `curl … | sh`) is not knowable → [].
const PRINTF_LINE_FORMATS = new Set(['%s\\n', '%s\\\\n']);
const NO_FEEDS = Object.freeze({ heredocs: [], hereStrings: [] });

// #7979: joins lists of fed texts, stdin texts or scripts. It keeps every entry, in order: one shell runs a text each
// time it comes, so the same text two times can mean more than one time (`NAME+=`). A copy copies references, not
// characters, so each entry is charged LIST_ENTRY_WORK to the reader budget before the copy; a caller that makes a new
// string from the texts charges its characters. The reader budget so ends at MAX_SCAN_CHARACTERS / LIST_ENTRY_WORK
// (524,288) entries, over all the lists of a command.
const LIST_ENTRY_WORK = 16;
function gatherTexts(lists) {
  const out = [];
  for (const list of lists) {
    chargeReader(LIST_ENTRY_WORK * list.length);
    helperSteps += list.length;
    for (const text of list) out.push(text);
  }
  return out;
}

// `texts` joined by newlines, a new string, so its characters are charged to the reader budget before it is made.
function joinTexts(texts) {
  if (texts.length > 1) chargeReader(texts.reduce((n, text) => n + text.length + 1, 0));
  return texts.join('\n');
}

// The texts heredoc tokens `heredocs` are read as (heredocTexts), in order.
const heredocListTexts = (heredocs) => (heredocs.length === 0 ? [] : gatherTexts(heredocs.map(heredocTexts)));

function reconstructedScripts(words, ctx, feeds = NO_FEEDS) {
  // Each reading of the command (commandReadings), the earlier first.
  const cmds = commandReadings(words);
  if (cmds.length < 2) return cmds.length ? scriptsWritten(cmds[0], ctx, feeds) : [];
  // A Set, as before #7979: a script two readings give is kept one time.
  return [...new Set(gatherTexts(cmds.map((cmd) => scriptsWritten(cmd, ctx, feeds))))];
}

// What a bare `cat` or a `tee` prints when its stdin is a heredoc or here-string in the command text (#6182): `feeds`,
// the bodies and strings given to it, each on its own and joined by a newline. `cat file` (an operand that is not `-`)
// reads no stdin, so its output is not knowable here.
function catPrintedTexts(cmd, feeds) {
  return catReadsFilesOnly(cmd.operands) ? [] : fedTexts(feeds);
}

function fedTexts(feeds) {
  // One text or none is no new list, so a long body that one `cat` prints costs nothing here.
  if (feeds.heredocs.length + feeds.hereStrings.length < 2) return [...feeds.heredocs, ...feeds.hereStrings];
  const parts = gatherTexts([feeds.heredocs, feeds.hereStrings]);
  return gatherTexts([parts, [joinTexts(parts)]]);
}

// The two lists as one: one of them itself where the other is empty, so the commands of a group share what the group
// is given.
function joinedFeeds(own, given) {
  if (own.length === 0) return given;
  if (given.length === 0) return own;
  return gatherTexts([own, given]);
}

// The command words of one segment's tokens: the redirect targets (`<<<` text, `> file`) are not operands of the
// command, nor is a `{name}` word naming the fd a redirect opens (`{fd}<<< x`).
function commandWords(segTokens) {
  const words = [];
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    if (t.kind === 'op') {
      if (!t.dup && segTokens[k + 1] && segTokens[k + 1].kind === 'word') k++;
      continue;
    }
    if (t.kind === 'word' && !t.namesFd) words.push(t);
  }
  return words;
}

// The here-string targets of one segment's tokens (`cat <<< 'text'`): the word after each `<<<` operator.
// A segment's tokens are read once, however many commands ask for their targets (one for each find action); the list
// given out is shared, so a caller copies it before it adds to it.
const HERE_STRINGS = new WeakMap();
function hereStringTargets(segTokens) {
  const kept = HERE_STRINGS.get(segTokens);
  if (kept !== undefined && kept.length === segTokens.length) return kept.out;
  const out = [];
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    if (t.kind !== 'op' || t.dup || !t.text.endsWith('<<<')) continue;
    const target = segTokens[k + 1];
    if (target && target.kind === 'word') out.push(target.text);
  }
  helperSteps += segTokens.length;
  HERE_STRINGS.set(segTokens, { length: segTokens.length, out });
  return out;
}

// The heredoc bodies of each segment, keyed by the `bySeg` map the scan builds, so a shell reading a pipe can reach
// the bodies of the segment upstream of it without every scanner taking another parameter.
const heredocBodiesBySegMap = new WeakMap();

// The tokens that stand before the last here-document of their segment that is the command's stdin (stdinText).
const BEFORE_HEREDOC = new WeakSet();
// For another descriptor: the token right before a here-document, with the descriptors of those after it.
const HEREDOC_AFTER = new WeakMap();

// #7978: the texts that heredoc token `h` is read as, as a script or as printed text. A quoted tag delivers the body
// as written. Else the shell that opens the heredoc delivers it one escape level down: the backslash before `$`, a
// backtick or `\` is removed, and a backslash before a newline is removed with the newline, in one pass from the left.
// The body as written is read too. The pass is made one time for a token and charged.
function heredocTexts(h) {
  if (h.texts === undefined) {
    h.texts = [h.text];
    if (!h.quoted && h.text.includes('\\')) {
      chargeReader(h.text.length);
      const delivered = h.text.replace(/\\([\\$`\n])/g, (_, c) => (c === '\n' ? '' : c));
      if (delivered !== h.text) h.texts.push(delivered);
    }
  }
  return h.texts;
}

// `feeds` is what the command's own heredocs and here-strings give a `cat` or `tee` to print (#6182).
function scriptsWritten(cmd, ctx, feeds = NO_FEEDS) {
  if (cmd.base === 'cat') return catPrintedTexts(cmd, feeds);
  if (cmd.base === 'tee') return fedTexts(feeds); // tee prints its stdin (the files it writes are outputs)
  if (cmd.base === 'echo') {
    let start = 0;
    while (start < cmd.operands.length && /^-[neE]+$/.test(cmd.operands[start].text)) start++;
    const joined = cmd.operands.slice(start).map((w) => w.text).join(' ');
    if (!joined.includes('\\')) return [joined];
    charge(ctx, joined.length);
    const decoded = printfEscapes(joined, 'b').text.replaceAll('\0', ' ');
    return decoded === joined ? [joined] : [joined, decoded];
  }
  if (cmd.base !== 'printf') return [];
  const texts = cmd.operands.map((w) => w.text);
  const scripts = [texts.join(' ')];
  if (!texts.length) return scripts;
  const [format, ...args] = texts;
  if (PRINTF_LINE_FORMATS.has(format)) scripts.push(args.join('\n'));
  if (format === '%s' || PRINTF_LINE_FORMATS.has(format)) scripts.push(args.join(''));
  if (!format.includes('%')) {
    const decoded = decodeAnsiCBash(format.replace(/\\0(?![0-7])/g, ' '));
    if (decoded !== format) scripts.push(decoded);
  }
  const rest = texts[0] === '--' ? texts.slice(1) : texts;
  if (!rest.length) return scripts;
  // Each argument is written once, and each pass over the format is charged before it runs.
  charge(ctx, rest.slice(1).reduce((n, t) => n + t.length, 0));
  const written = printfOutput(rest, (n) => charge(ctx, n + 1)).replaceAll('\0', ' ');
  if (!scripts.includes(written)) scripts.push(written);
  return scripts;
}

// Same rule applied to a `<( … )` / `>( … )` inner script: the scripts its
// first segment may amount to, as before, and (#5492: `<(echo a; echo "…")`)
// what each echo / printf segment writes, a line each. The alternatives are
// scanned apart, since joining them could let a quote in one swallow another.
function reconstructedProcsubs(inner, reading, ctx) {
  const { tokens } = tokenizeCharged(inner, reading);
  const bySeg = new Map();
  const segTokens = new Map();
  const heredocsBySeg = new Map();
  const bodiesBySeg = new Map();
  const sepAfter = new Map();
  for (const t of tokens) {
    if (t.kind === 'sep') sepAfter.set(t.seg, t.text);
    if (t.kind === 'heredoc') {
      if (!heredocsBySeg.has(t.seg)) heredocsBySeg.set(t.seg, []);
      heredocsBySeg.get(t.seg).push(...heredocTexts(t));
      if (!bodiesBySeg.has(t.seg)) bodiesBySeg.set(t.seg, []);
      bodiesBySeg.get(t.seg).push(t);
    }
    if (t.kind === 'op' || t.kind === 'word') {
      if (!segTokens.has(t.seg)) segTokens.set(t.seg, []);
      segTokens.get(t.seg).push(t);
    }
    if (t.kind !== 'word') continue;
    if (!bySeg.has(t.seg)) bySeg.set(t.seg, []);
    bySeg.get(t.seg).push(t);
  }
  const perSeg = [...bySeg.values()].map((words) => reconstructedScripts(words, ctx));
  const lists = [...perSeg];
  const lines = perSeg.filter((alts) => alts.length).map((alts) => alts[0]);
  if (lines.length > 1) lists.push([joinTexts(lines)]);
  const scripts = gatherTexts(lists);
  const firstReadings = new Map([...bySeg.keys()].map((seg, k) => [seg, perSeg[k]]));
  // Beside those, what a segment's `cat` or `tee` prints from its heredocs and here-strings (#6182:
  // `bash <(cat <<EOF …)`, `source <(cat <<< '…')`), its redirect targets dropped from its words.
  const added = { written: new Set(scripts), scripts, again: [] };
  const writers = [];
  for (const [seg, toks] of segTokens) {
    const first = firstReadings.get(seg) || [];
    const feeds = { heredocs: heredocsBySeg.get(seg) || [], hereStrings: hereStringTargets(toks) };
    const cmdWords = commandWords(toks);
    // A segment with no redirect to drop and no here-document is read above already.
    const readAbove = cmdWords.length === (bySeg.get(seg) || []).length && !feeds.heredocs.length;
    const second = readAbove ? [] : gatherTexts([reconstructedScripts(cmdWords, ctx, feeds)]);
    addPrinted(second, first, added);
    const piped = pipedOn(seg, sepAfter, segTokens.get(seg + 1), heredocsBySeg.get(seg + 1));
    const after = sepAfter.get(seg) === '&' ? segTokens.get(seg + 1)?.[0] : undefined;
    const before = sepAfter.get(seg - 1);
    writers.push({ cmdWords: pastReserved(cmdWords), feeds, bodies: bodiesBySeg.get(seg), segTokens: toks, piped, after, before });
  }
  for (const text of added.again) scripts.push(text);
  // The scripts above hold each write apart, and those of `cat` and `tee` after those of `echo` and `printf`; one more
  // holds all of them as the reader gets them.
  for (const text of writtenInOrder(writers)) scripts.push(text);
  return scripts;
}

// The operator connecting segment `s` to the nearest PRECEDING segment that has
// word tokens, skipping empty grouping segments (`(echo cat .env) | bash` has an
// empty segment between `)` and `|`). Returns { op, prevSeg }.
// The walk back is made once for a segment, however many commands ask (one for each find action). A kept answer stays
// correct: each caller fills `bySeg` and `sepAfter` from all the tokens before it asks, and nothing writes to them
// after that.
const PRECEDING_OPS = new WeakMap();
function precedingOp(s, bySeg, sepAfter) {
  let kept = PRECEDING_OPS.get(bySeg);
  if (kept === undefined || kept.sepAfter !== sepAfter) {
    kept = { sepAfter, found: new Map() };
    PRECEDING_OPS.set(bySeg, kept);
  }
  let found = kept.found.get(s);
  if (found === undefined) {
    found = walkBack(s, bySeg, sepAfter, kept.found);
  }
  return found;
}

// The walk goes back to a segment with words or with a kept answer, and then keeps the answer of each segment on the way
// to `s`, so each segment is walked one time however many are asked.
function walkBack(s, bySeg, sepAfter, found) {
  const hasWords = (k) => (bySeg.get(k) || []).some((t) => t.kind === 'word');
  // The operator so far, with the separator after segment `q` added; `p` is the segment with words.
  const step = (op, q, p) => {
    const text = sepAfter.get(q);
    // A newline after a pipe, on a line with no words (`a |` then `b`, or a comment), continues the pipeline (#6282).
    if (text === '\n' && q > p && (op === '|' || op === '|&')) return op;
    return text !== undefined && !GROUPING_SEPS.has(text) ? text : op; // last non-grouping wins
  };
  let k = s;
  while (k > 0 && !found.has(k) && !hasWords(k - 1)) k--;
  let answer = found.get(k) ?? (k > 0 ? { op: step(undefined, k - 1, k - 1), prevSeg: k - 1 } : { op: undefined, prevSeg: -1 });
  helperSteps += s - k + 1;
  found.set(k, answer);
  while (k < s) {
    k++;
    if (answer.prevSeg >= 0) answer = { op: step(answer.op, k - 1, answer.prevSeg), prevSeg: answer.prevSeg };
    found.set(k, answer);
  }
  return answer;
}

// #5513: the same scan under the other readings of a heredoc: bash 3.2.57's `$( )` span
// (bodies not skipped) and the earlier tag reading (tag ends at any whitespace). Only a
// command that opens a heredoc can read differently, so the extra passes are skipped for
// every other command. One that met a brace tag gets both span readings with the brace
// read the earlier way as well: that test is the flag, not the text, because a body can
// spell its `<<` so that only the nested scan sees it (`eval ': <''<} …'`). Every pass
// shares `ctx`, so MAX_SCAN_WORK bounds the whole command.
// #6584: the delimiter-prefix reading differs from the whole-line one only where some line begins with a
// heredoc's delimiter and carries more text after it. This test is the gate for that pass, so a command with
// no such line (nearly every command) spends nothing on it and the budget pins of #5255 are untouched. It
// over-approximates: any `<<` whose delimiter is not a plain word or a quoted word (`<<$'x'`, `<<"a"b`) and
// an empty delimiter (`<<""`, where every non-empty line is a prefix line) are taken as "may exist".
const PREFIX_GATE_MAX_TAGS = 16;
function heredocPrefixLineMayExist(command) {
  const open = /(?<!<)<<(?!<)-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z0-9_]+)|)/g;
  const tags = new Set();
  let m;
  while ((m = open.exec(command)) !== null) {
    const tag = m[1] ?? m[2] ?? m[3];
    // A tag that starts with a blank cannot be told from the blanks before it, so it counts as "may exist".
    if (tag === undefined || tag === '' || tag[0] === ' ' || tag[0] === '\t') return true;
    tags.add(tag);
    // The comparisons below are not charged to the scan budget, so a command holding many distinct tags takes the
    // budgeted pass instead (a too-complex result there is a deny).
    if (tags.size > PREFIX_GATE_MAX_TAGS) return true;
  }
  if (tags.size === 0) return false;
  // One look at each line start for each tag: a line that begins with a tag, past its blanks, and goes on.
  for (let start = 0; start !== -1;) {
    let at = start;
    while (command[at] === ' ' || command[at] === '\t') at++;
    helperSteps += at - start + tags.size;
    for (const tag of tags) {
      const after = command[at + tag.length];
      if (after !== undefined && after !== '\n' && command.startsWith(tag, at)) return true;
    }
    const newline = command.indexOf('\n', at);
    start = newline === -1 ? -1 : newline + 1;
  }
  return false;
}

function findSecretReadUnderOtherReadings(command, ctx = newScanContext()) {
  const scanUnder = (bodiesSkipped, tagsAsWords, braceTags, joinsLines = false, prefixEnds = false) => {
    // #6560: an exempt path's read-only verdict is cached from the first reading that meets it; a heredoc
    // reading can see a command the earlier one did not (bash's `${x #}` tag word vs dash's comment), so each
    // reading judges the line under its own tokenization, as findSecretReadUnderEachShellReading does.
    exemption.bashReadOnly = null;
    heredocBodiesSkippedInSpans = bodiesSkipped;
    heredocTagsAsWords = tagsAsWords;
    heredocBraceTags = braceTags;
    heredocJoinsLines = joinsLines;
    heredocPrefixEnds = prefixEnds;
    orphanBodies = false;
    inHeredocPass = true;
    try {
      return findSecretRead(command, 0, ctx);
    } finally {
      heredocBodiesSkippedInSpans = true;
      heredocTagsAsWords = true;
      heredocBraceTags = true;
      heredocJoinsLines = false;
      heredocPrefixEnds = false;
      orphanBodies = true;
      inHeredocPass = false;
    }
  };
  // The first reading with no queue is the guard as it was before #5515 (a queued orphan can take lines another shell runs);
  // it differs from the queue reading only when an orphan was queued.
  // Its nesting-too-deep result is kept for last, as scanBashCommand keeps the first reading's: a read an other reading finds
  // outranks it (#6136).
  const compat = orphanQueued ? scanUnder(true, true, true) : null;
  // A body line ending in `\` can only change where a body ends when the command holds a `\<newline>`.
  const hit = (compat !== null && compat.code !== 'nesting-too-deep' ? compat : null) ||
    (command.includes('<<')
      ? scanUnder(false, true, true) || scanUnder(true, false, true) ||
        (command.includes('\\\n') ? scanUnder(true, true, true, true) : null) ||
        (heredocPrefixLineMayExist(command) ? scanUnder(true, true, true, false, true) : null)
      : null);
  if (hit) return hit;
  return (braceTagRead ? scanUnder(true, true, false) || scanUnder(false, true, false) : null) ||
    findSecretReadUnderShellReadings(command, ctx) || compat;
}

// #5523: the readings declared beside crIsWhitespace. They run after every earlier
// reading, which have already answered, and each scans with the plain reading alone
// (inShellReading): #5255's readings of `$'…'` are not composed with their scan (see
// Documented gaps). Each is skipped only for a command lacking a character it needs.
const dollarCount = (c) => { let n = 0; for (const ch of c) if (ch === '$' && ++n === 2) break; return n; };
const needsCr = (c) => c.includes('\r');
const needsJoin = (c) => c.includes('<') && c.includes('\\') && c.includes('\n');
const needsZsh = (c) => c.includes('{') || c.includes('}') || (c.includes('(') && c.includes('#'));
// `$$` reads as one unit only where it changes what follows: before `{` (`$${`) or `(` (`$$(`).
const needsSpans = (c) => c.includes('`') || (c.includes('$') && c.includes('(')) || (dollarCount(c) === 2 && c.includes('{'));
const setCr = (on) => { crIsWhitespace = !on; };
const setJoin = (on) => { heredocLinesJoined = on; };
const setZsh = (on) => { zshGrouping = on; };
const setSpans = (on) => { shellSpans = on; dollarDollarIsAWord = on; };
const setBash32Spans = (on) => { heredocBodiesSkippedInSpans = !on; };
const countTrue = (...xs) => xs.filter(Boolean).length;
// Each construct is read on its own, then in three composed readings for a command mixing
// several. A composed reading runs only when two or more of its parts apply; otherwise it
// would read exactly as one of the single readings, or as #5513's.
//  - bash and dash read a CR, a joined heredoc line and these spans in one script, so
//    `<CR>#;echo $${x; cat y` needs CR and `$$` at once.
//  - zsh reads its grouping with the CR and join readings and the spans, but without the
//    `$$` rule: its lexer reads `$$((` as `$` and an arithmetic `$((…))`, whose spans it
//    runs. So this reading also runs, with no grouping character, for a command holding two
//    `$` and a span, where it differs from the spans reading only by that rule.
//  - bash 3.2 reads the bash readings together with #5513's heredoc span, where a `)` in a
//    heredoc body inside `$( )` closes the substitution. Its gate is a `<`, not `<<`: eval
//    and `bash -c` assemble `<<` from `<''<` or `<\<`, and a single `<` is never assembled.
// #7978: judgeBashCommand judges the command, then the text with its printed spans filled. While it judges a filled
// text, printedVariant is the reading of echo's escapes (0 or 1), and scanCommand fills the scripts it rescans too.
// The earlier scans note whether a rescanned script has a span to fill (printedSeen).
let printedVariant = null;
let printedSeen = false;
let printedTwoWays = false;
const SHELL_READINGS = [
  { applies: needsCr, set: setCr },
  { applies: needsJoin, set: setJoin },
  { applies: needsZsh, set: setZsh },
  { applies: needsSpans, set: setSpans },
  {
    applies: (c) => countTrue(needsCr(c), needsJoin(c), needsSpans(c)) >= 2,
    set: (on) => { setCr(on); setJoin(on); setSpans(on); },
  },
  {
    applies: (c) => (needsZsh(c) ? countTrue(needsCr(c), needsJoin(c), needsSpans(c)) >= 1
      : dollarCount(c) === 2 && needsSpans(c)),
    set: (on) => { setCr(on); setJoin(on); setZsh(on); shellSpans = on; },
  },
  {
    applies: (c) => c.includes('<') && (needsCr(c) || needsJoin(c) || needsSpans(c)),
    set: (on) => { setBash32Spans(on); setCr(on); setJoin(on); setSpans(on); },
  },
];

// Each reading is a findSecretRead pass, with the plain reading alone, on the command's one
// budget (scanBashCommand), so a reading that finds it spent is `command-too-complex`, as
// #5513's passes are. An error that is not a limit is a bug: like one in #5255's readings
// (scanEachWay) it is kept for main's `reading-failed` diagnostic and the next reading runs.
function findSecretReadUnderShellReadings(command, ctx) {
  const readOnlyBefore = exemption.bashReadOnly;
  try {
    return findSecretReadUnderEachShellReading(command, ctx);
  } finally {
    // #4432: these readings' judgments of the line are theirs alone. The scan by grammar (#5267), which runs
    // after them, finds the cached judgment as the scans before them left it.
    exemption.bashReadOnly = readOnlyBefore;
  }
}

function findSecretReadUnderEachShellReading(command, ctx) {
  for (const reading of SHELL_READINGS) {
    if (!reading.applies(command)) continue;
    // #4432's exemption holds on a line judged read-only, and `isExemptSecret` caches that verdict from
    // the first reading to meet a secret. A reading can see a command an earlier one did not (the `mv`
    // in `{cat P};cat $${x; mv a b; cat P }` is hidden from the zsh reading, not from the spans one), so
    // each reading judges the line again under its own flags.
    exemption.bashReadOnly = null;
    reading.set(true);
    inShellReading = true;
    try {
      const hit = findSecretRead(command, 0, ctx);
      if (hit) return hit;
    } catch (e) {
      // findSecretRead returns its own limits as a block, so none is known to get here. One that did is a block too,
      // returned and not rethrown: readBashReadings takes a thrown limit other than a RangeError for a hook error,
      // which allows the command by default.
      if (unfinishedBy(e)) return scanLimit || { code: 'command-too-complex', text: '' };
      if (readingBug === null) readingBug = e;
    } finally {
      inShellReading = false;
      reading.set(false);
    }
  }
  return null;
}

// zsh runs `{cmd}` with no blank (#6138): check again under the read scan's zsh grouping reading.
// A bug in that reading is reported like any reading's (findSecretReadUnderEachShellReading).
function findDebuggerCliSpawnGrouped(command) {
  if (!needsZsh(command)) return null;
  setZsh(true);
  try {
    return findDebuggerCliSpawn(command, 0);
  } catch (e) {
    if (unfinishedBy(e)) throw e;
    if (readingBug === null) readingBug = e;
    return null;
  } finally {
    setZsh(false);
  }
}

// The debugger-spawn scan, under the earlier reading of a brace tag as well.
// It reads spans as it did before #5515 (no heredoc queue): a queued orphan takes lines a real shell runs
// (`echo $(cat <<EOF) x` then `claude --agent gsd-debugger` spawns it).
function findDebuggerCliSpawnEitherWay(command) {
  orphanBodies = false;
  const read = () => scanShiftToo(command, () => findDebuggerCliSpawn(command, 0));
  try {
    const spawn = scanShiftToo(command, () => findDebuggerCliSpawn(command, 0) ?? findDebuggerCliSpawnGrouped(command));
    if (spawn !== null || !braceTagRead) return spawn;
    heredocBraceTags = false;
    try {
      return read();
    } finally {
      heredocBraceTags = true;
    }
  } finally {
    orphanBodies = true;
  }
}

// Returns the block as `{ code, text }` — a secret read (secretRead), or a
// `$'…'` word with no value to check (tokenize's `unreadable`) — or null. A command holding dollar-quoting,
// or a run of `$` before `{` or `(` (where bash and zsh read the run
// differently, tokenize), is scanned under every reading (see the
// dollar-quoting section): bash's, zsh's and dash's readings first, then the
// plain one, which is the scan as it was before #5255. A command holding neither
// gets the plain scan alone, so for it the guard is the pre-#5255 guard by
// construction, and for a brace in a heredoc tag by the extra passes
// (findSecretReadUnderOtherReadings). "Holding" is tested on the text with its `\<newline>`
// continuations removed, because bash joins them before it reads a quote:
// `$\<newline>'x'` is `$'x'`. A run of 2+ `$` before `{` or `(` always ends in
// `$${` or `$$(`, so a substring test finds it in linear time.
// A body the scan rescans (depth > 0) goes to rescanCommand; depth 0 is the
// command itself. `ctx` is the command's git and work state (newScanContext);
// a scan past MAX_SCAN_WORK returns the limit it hit (scanLimit).
function findSecretRead(command, depth, ctx = newScanContext()) {
  if (depth > 0) return rescanCommand(command, depth, ctx);
  if (!inHeredocPass) {
    braceTagRead = false;
    orphanQueued = false;
  }
  heldNested = null;
  scanUnfinished = false;
  scanLimit = null;
  readingsRan = false;
  firstBraceTexts.clear();
  spanBodies.clear();
  if (!budgetHeld) {
    workLimit = MAX_SCAN_WORK;
    scanBudget = MAX_SCAN_CHARACTERS;
    readerSteps = MAX_SCAN_CHARACTERS;
    budgetSize = MAX_SCAN_CHARACTERS;
    separatorSteps = MAX_SCAN_SEPARATORS;
    separatorSize = MAX_SCAN_SEPARATORS;
    readerSpent = false;
    scanSpent = false;
    helperSteps = 0;
    overflowedTexts = new Map();
  }
  let hit = null;
  let failure = null;
  try {
    hit = readEachWay(command, 0, ctx);
  } catch (e) {
    if (unfinishedBy(e)) scanUnfinished = true;
    else failure = e;
  }
  // A parser error in the plain reading is the hook's crash (fail open, see
  // header), but only after the scan with the `${…}` reader off has had its say, and
  // a scan that could not finish is still denied.
  const unfinished = scanUnfinished;
  if (hit === null && readingsRan && (!unfinished || failure !== null)) hit = readAsBefore(command, ctx);
  if (hit !== null) return hit;
  // A scan that could not finish is the more specific verdict than a body held for being nested too deep (#6136).
  if (heldNested !== null && !(heldNested.code === 'nesting-too-deep' && (unfinished || scanUnfinished))) return heldNested;
  if (scanLimit !== null) return scanLimit;
  if (unfinished || scanUnfinished) return { code: 'command-too-complex', text: '' };
  if (failure !== null) throw failure;
  return null;
}

// `scan` over `command` with spans closed by bash 5's grammar (#5267), or null.
// scanBashByGrammar runs it, on what the scans before it left of the command's
// budgets: it sets none of them, and all of the readers' work is charged to them. A hit
// there is a deny. A command it cannot finish, by a spent budget, the readers' depth
// limit or a stack overflow, ends as `command-too-complex`, as in any other pass, never
// as an allow. The one bound refilled here, per scan, is probeBudget, which decides only
// how far a `((` reads ahead.
// When a pass handed a waiting heredoc to the queue (readSpanClose) and found nothing,
// the scan runs once more with the hand-over off, on what is left of the same budgets,
// and a hit there is a deny too.
function scanByGrammar(scan, command) {
  closeByCount = false;
  probeBudget = MAX_COMMAND_LENGTH;
  grammarHanded = false;
  try {
    const hit = scan(command);
    if (hit !== null || !grammarHanded) return hit;
    grammarHandover = false;
    probeBudget = MAX_COMMAND_LENGTH;
    return scan(command);
  } finally {
    grammarHandover = true;
    closeByCount = true;
  }
}


// Set when readEachWay ran the readings on `command` or a body it rescans.
let readingsRan = false;

// Set while scanBashCommand runs, so findSecretRead leaves the budgets alone.
let budgetHeld = false;

// The size the budgets were last set to (workSpent).
let budgetSize = MAX_SCAN_CHARACTERS;

// The Bash scan of `command`: findSecretRead, then #5513's heredoc passes
// (findSecretReadUnderOtherReadings), every one of them, with readAsBefore
// inside each, on ONE pair of budgets set here (scanBudget, readerSteps).
// A pass that finds the budgets spent stops at once, so the scan's total work
// is bounded per command, not per pass: a command with no read found by then
// is `command-too-complex`. The Kilo and OpenCode adapters run the hook under
// an 8 s timeout, and a hook they stop gives no verdict, so the bound is on
// the whole command. `budget` is for tests, which pin the boundary on a small
// one, or lift every budget (`workBudget` too) to reach the readers; the hook passes none.
function scanBashCommand(command, budget = MAX_SCAN_CHARACTERS, separatorBudget = MAX_SCAN_SEPARATORS, workBudget = MAX_SCAN_WORK) {
  setCommandBudget(budget, separatorBudget, workBudget);
  return scanBashReading(command);
}

// Sets the budgets one Bash command's scans share (scanBashCommand).
function setCommandBudget(budget = MAX_SCAN_CHARACTERS, separatorBudget = MAX_SCAN_SEPARATORS, workBudget = MAX_SCAN_WORK) {
  workLimit = workBudget;
  scanBudget = budget;
  readerSteps = budget;
  budgetSize = budget;
  separatorSteps = separatorBudget;
  separatorSize = separatorBudget;
  readerSpent = false;
  scanSpent = false;
  commandWork = 0;
  helperSteps = 0;
  overflowedTexts = new Map();
}

// The MAX_SCAN_WORK units the command's earlier `env -S` readings spent: each
// reading's git and work state (newScanContext) starts from them, so the work
// budget, like the character budgets, covers every reading of the command.
let commandWork = 0;

// The work budget charge() holds a command to: MAX_SCAN_WORK, unless a test
// lifted it (setCommandBudget).
let workLimit = MAX_SCAN_WORK;

// scanBashCommand's scan of `command`, on what is left of the budgets: the hook
// runs it once per `env -S` reading (ENV_S_READINGS) after setting them once, so
// every reading of a command spends from the one budget (#5514).
function scanBashReading(command) {
  const ctx = newScanContext(commandWork);
  budgetHeld = true;
  spanSeen = false;
  braceWordSeen = false;
  braceZshSeen = false;
  try {
    const verdict = scanEveryHeredocWay(command, ctx);
    if (verdict !== null || !braceWordSeen) return verdict;
    // #6142: a word with an unquoted brace group is many words to bash and zsh, so the command is scanned again
    // with each such word replaced by them, and they take its place (`grep .env{,}` names `.env` as a file). The
    // scan of the words as written stands first, so nothing it denies is allowed; dash, which has no brace
    // expansion, reads them that way. A command with a group zsh reads apart (braceZshSeen) is scanned a third
    // time as zsh reads it, so `cat {-..9}env` is a read of `.env`.
    bracesSpliced = 'bash';
    try {
      const bash = scanEveryHeredocWay(command, ctx);
      if (bash !== null || !braceZshSeen) return bash;
      bracesSpliced = 'zsh';
      return scanEveryHeredocWay(command, ctx);
    } finally {
      bracesSpliced = false;
    }
  } finally {
    commandWork = ctx.work;
    budgetHeld = false;
  }
}

// findSecretRead, then #5513's heredoc passes when it finds nothing.
function scanEveryHeredocWay(command, ctx) {
  const first = findSecretRead(command, 0, ctx);
  if (first !== null && first.code !== 'nesting-too-deep') return first;
  // A body held for being nested too deep leaves the other readings their say: a read or an unfinished scan they
  // report outranks it (#6136), and it stands when they find nothing more.
  const second = findSecretReadUnderOtherReadings(command, ctx);
  return second !== null && second.code !== 'nesting-too-deep' ? second : (first || second);
}

// The debugger-spawn check of `command` (findDebuggerCliSpawnEitherWay), on
// what scanBashCommand left of the command's budget: a `debugger-cli-spawn`
// block, `command-too-complex` when the budget runs out first, or null.
function scanDebuggerSpawn(command) {
  budgetHeld = true;
  try {
    const spawn = findDebuggerCliSpawnEitherWay(command);
    return spawn === null ? null : { code: 'debugger-cli-spawn', text: spawn };
  } catch (e) {
    if (e === SCAN_BUDGET_SPENT) return { code: 'command-too-complex', text: '' };
    throw e;
  } finally {
    budgetHeld = false;
  }
}

// The Bash scan with spans closed by bash 5's grammar (#5267): scanBashReadings runs
// it after each reading's secret scan and debugger-spawn check, on what they left of
// the command's budgets, and only when one of them met a span (spanSeen). The secret-read scan, then the
// debugger-spawn check, each through scanByGrammar. A hit is a deny, and a command it
// cannot finish is `command-too-complex`, as in the scans before it.
function scanBashByGrammar(command) {
  if (!spanSeen) return null;
  const ctx = newScanContext(commandWork);
  budgetHeld = true;
  braceWordSeen = false;
  braceZshSeen = false;
  try {
    const hit = scanByGrammar((c) => findSecretRead(c, 0, ctx), command);
    if (hit !== null) return hit;
    if (braceWordSeen) {
      const braced = scanBraceWords(() => scanByGrammar((c) => findSecretRead(c, 0, ctx), command));
      if (braced !== null) return braced;
    }
    const spawn = scanByGrammar(findDebuggerCliSpawnEitherWay, command);
    return spawn === null ? null : { code: 'debugger-cli-spawn', text: spawn };
  } catch (e) {
    if (e === SCAN_BUDGET_SPENT || stackRanOut(e)) return { code: 'command-too-complex', text: '' };
    throw e;
  } finally {
    commandWork = ctx.work;
    budgetHeld = false;
  }
}

// #6142: the secret scan `scan` again with each brace word made into its words, as bash makes them, then as
// zsh does when a group it reads apart was met (braceZshSeen): scanBashReading's order, so a word only the
// grammar scan reads (a `case` arm in `$( )`), or a command only the further reading finds (`if true; then
// curl …`, #5779), is read as the counting scans read one.
function scanBraceWords(scan) {
  bracesSpliced = 'bash';
  try {
    const bash = scan();
    if (bash !== null || !braceZshSeen) return bash;
    bracesSpliced = 'zsh';
    return scan();
  } finally {
    bracesSpliced = false;
  }
}

// The further reading of `command` (#5779, furtherReading): the secret and debugger-spawn scans again, with the command
// resolved past the words the plain walk stops at. main runs it after scanBashReadings allowed, so it can add a denial
// and cannot lose one. It reads an `env -S` string unsplit, then split by each splitting reading once it met a split
// option, judging the #4432 line under each. It runs without bash's subscript joins, then with them if that pass saw
// where a join could start; when one met a raw `{name}` right before `&>` (namedFdAmpSeen), each that ran again, taking
// zsh's named fd there (namedFdBeforeAmp); when one met a run of `$` whose reading a `\$` or an even count changes
// (dollarRunChoiceSeen), each ran again with a `\$` counted in the run (dollarRunsBlind). The passes run on one budget
// of their own the size the plain scans get (`budget`, `separatorBudget` and `workBudget` are for tests). A secret scan that met a
// brace group runs again with the group's words (scanBraceWords), and each pass that met a span ends with the grammar
// scan (#5267), as a reading does. Its verdict:
//   - a stack overflow or a spent budget, the git work budget (MAX_SCAN_WORK) included, is `command-too-complex` (an overflow in
//     the spawn scan is thrown, as from scanDebuggerSpawn);
//   - any other error is a scan error: null, and furtherThrew set, so main gives
//     the command the host's crash policy (#5784).
// A hook timeout is the adapter's: Claude Code reads it as no decision; Pi refuses.
let furtherThrew = false;
// Runs `read` with env's `-` right after `--` taken as GNU's `-i`, when a pass met one; null otherwise.
function underGnuEnvDash(read) {
  if (!envDashAfterEndSeen) return null;
  envDashAfterEnd = true;
  try {
    return read();
  } finally {
    envDashAfterEnd = false;
  }
}
function readFurther(command) {
  // Each pair is [namedFdBeforeAmp, subscriptJoins]. The loop runs them read as written, then again with
  // dollarRunsBlind once a pass met a run of `$` whose reading a `\$` or an even count changes
  // (dollarRunChoiceSeen); its first line skips a pair whose condition no earlier pass met.
  const passes = [[false, false], [false, true], [true, false], [true, true]];
  const ctx = newScanContext(commandWork);
  budgetHeld = true;
  envSReading = ENV_S_READINGS[0];
  exemption.bashReadOnly = null;
  furtherReading = true;
  joinCandidate = false;
  namedFdAmpSeen = false;
  envDashAfterEndSeen = false;
  dollarRunChoiceSeen = false;
  // Each scan runs under its own catch, as scanBashReadings runs its own, so one
  // that throws leaves the scans and the pass after it their say.
  const attempt = (scan) => {
    try {
      return scan();
    } catch (e) {
      if (e instanceof RangeError || e === SCAN_BUDGET_SPENT || e instanceof ScanLimitError) throw e;
      furtherThrew = true;
      return null;
    }
  };
  try {
    for (const [ampFd, joins, blind] of [...passes.map((p) => [...p, false]), ...passes.map((p) => [...p, true])]) {
      if ((joins && !joinCandidate) || (ampFd && !namedFdAmpSeen) || (blind && !dollarRunChoiceSeen)) continue;
      dollarRunsBlind = blind;
      namedFdBeforeAmp = ampFd;
      subscriptJoins = joins;
      spanSeen = false;
      splitSeen = false;
      const readAsWritten = () => attempt(() => findSecretRead(command, 0, ctx)) || attempt(() => findSecretReadUnderOtherReadings(command, ctx));
      const secretRead = () => {
        braceWordSeen = false;
        braceZshSeen = false;
        const hit = readAsWritten();
        return hit !== null || !braceWordSeen ? hit : scanBraceWords(readAsWritten);
      };
      // The `env -S` readings run as in scanBashReadings: the splitting ones once a split option was met.
      for (const r of ENV_S_READINGS) {
        if (r.runs === 'split' && !splitSeen) continue;
        if (r.runs === 'split-or-throw' && !splitSeen && !furtherThrew) continue;
        envSReading = r;
        if (r.split) exemption.bashReadOnly = null;
        const hit = secretRead() || underGnuEnvDash(secretRead);
        if (hit !== null) return hit;
        const spawn = attempt(() => findDebuggerCliSpawnEitherWay(command));
        if (spawn !== null) return { code: 'debugger-cli-spawn', text: spawn };
      }
      envSReading = ENV_S_READINGS[0];
      commandWork = ctx.work; // scanBashByGrammar's own work state starts from it, and leaves what it spent there
      const grammar = attempt(() => scanBashByGrammar(command));
      ctx.work = commandWork;
      if (grammar !== null) return grammar;
      budgetHeld = true; // scanBashByGrammar lets it go
    }
    return null;
  } catch (e) {
    if (e instanceof RangeError) throw e;
    if (e === SCAN_BUDGET_SPENT || e instanceof ScanLimitError) return { code: 'command-too-complex', text: '' };
    furtherThrew = true;
    return null;
  } finally {
    budgetHeld = false;
    furtherReading = false;
    subscriptJoins = false;
    namedFdBeforeAmp = false;
    dollarRunsBlind = false;
    envSReading = ENV_S_READINGS[1];
  }
}

// readFurther, then once more with bash 5.3's function substitutions read, as scanBashReadings does (#5518).
function scanFurtherReading(command, budget = MAX_SCAN_CHARACTERS, separatorBudget = MAX_SCAN_SEPARATORS, workBudget = MAX_SCAN_WORK) {
  setCommandBudget(budget, separatorBudget, workBudget);
  furtherThrew = false;
  return furtherWithFunsubs(command);
}

function furtherWithFunsubs(command) {
  funsubSeen = false;
  const hit = readFurther(command);
  if (hit !== null || !funsubSeen) return hit;
  funsubs = { commands: new Map(), bodies: new Map() };
  try {
    return readFurther(command);
  } finally {
    funsubs = null;
  }
}

// The work the last scan charged against the budgets it had: characters to
// scanCommand's (`scan`) and the readers' (`reader`), separators to
// separatorSteps (`separators`), and whether a charge found one spent
// (`exhausted`). These are work done: a refused character charge charges
// nothing, and a tokenize's separators are charged after it ran.
function workSpent() {
  const spent = (left) => budgetSize - left;
  return {
    scan: spent(scanBudget), reader: spent(readerSteps), separators: separatorSize - separatorSteps, exhausted: readerSpent || scanSpent,
    helper: helperSteps,
  };
}

// Set while readAsBefore runs: ansiCBraceClose, findParenClose, doubleQuoteEnd
// and tokenize then end a `${…}` the simple way, and zshMathEnd reads nothing.
let asBefore = false;

// The scan of `command` with the `${…}` reader off, at every depth, and its
// verdict, whatever it is. The reader ends a `${…}` where the shell does far
// more often, but where the shell's grammar outruns it (a `#` comment or a
// `case` pattern's `)` in a `$( )` in a `${…}`) it can end one later than the
// shell and miss a read the simple end found. So nothing that scan blocks is
// allowed: findSecretRead runs it on a command the readings found nothing in,
// and blocks on what it blocks. It spends the command's budget, and fails closed
// (`command-too-complex`). A command the readings could not finish is denied
// anyway, so it is not read again; nor is one no reading reached, which that
// scan reads exactly as the plain one does.
function readAsBefore(command, ctx) {
  // #6560: this reading flips a tokenizer flag too, so it judges the exempt line's read-only verdict itself
  // and leaves the earlier readings' cached one as it found it (as findSecretReadUnderShellReadings does).
  const readOnlyBefore = exemption.bashReadOnly;
  exemption.bashReadOnly = null;
  asBefore = true;
  scanUnfinished = false;
  let hit = null;
  try {
    hit = readEachWay(command, 0, ctx);
  } catch (e) {
    if (!unfinishedBy(e)) throw e;
    scanUnfinished = true;
  } finally {
    asBefore = false;
    exemption.bashReadOnly = readOnlyBefore;
  }
  return hit;
}

// Set when a reading could not finish: the stack overflowed somewhere in
// it, or the command spent MAX_SCAN_CHARACTERS. Before, the plain reading's overflow reached the hook's fail-open
// crash policy, and the other readings' overflows were dropped, so past the
// overflow depth a command the scan had not finished was allowed — and the
// readings overflow sooner than the scan before #5255 did, so some commands
// that scan denied were allowed. A read found by any reading is still reported
// as that read; only a command with no read found and an unfinished reading
// is denied as `command-too-complex`. findSecretRead resets it per command.
let scanUnfinished = false;

// What is left of MAX_SCAN_CHARACTERS for the current command; scanCommand
// throws SCAN_BUDGET_SPENT, charging nothing, when a scan would take more than
// is left, and every later scan of the command throws at once, so an
// over-budget command stops in one pass.
let scanBudget = MAX_SCAN_CHARACTERS;

// What is left of the characters the readings' readers (ansiCBraceClose,
// zshMathEnd, and findParenClose and doubleQuoteEnd under a reading) may
// pass in the current command, set with scanBudget. They call each
// other, and when a `${`, `$(` or `$[` inside does not close, the one that
// called it goes on through the text after it and reads it again: so each
// `${$(` or `${"${` doubled their work (with `cat .env` on the line before,
// thirty `${$(` took 36 to 135 s to scan, depending on the host, and a few
// more outlast the hook's 120 s timeout, which lets the command run), and
// text after each unclosed `${$(` or `${"}`, or a
// run of unclosed `$[`, made it quadratic. scanBudget charges only
// scanCommand, which never saw that work. So each reader charges by distance,
// not by step: every character between where it last charged and where it now
// stands, however it got there (a helper's jump over a run of `$`, a quote, a
// `$'…'` span, a heredoc, a nested reader's span), and on a `${` that does not
// close, the rest of the string (unclosed). zshMathEnd, which only steps,
// charges each step. A span a nested reader passed is charged again by the
// reader that jumps over it, so one reader's charge covers another's. Spending
// this throws SCAN_BUDGET_SPENT too, so the reading is unfinished: the read on
// the line before is still named by the plain reading (unless the readings
// also spent scanBudget, which stops the plain reading too), and an
// unfinished command with no read found is denied as `command-too-complex`.
// The plain reading reads as before and charges nothing. The most any of the
// 1,384,856 real agent commands above passes is 339,388.
let readerSteps = MAX_SCAN_CHARACTERS;

// Set when a charge would take more than is left: readerSpent for readerSteps,
// scanSpent for scanBudget and separatorSteps. Every later charge to the same
// budget in the same command then throws too, so a pass that finds it spent
// stops at once.
// The readers' latch stops only the readings that charge them, so the plain
// reading still runs, and can still name a read, after they have spent theirs.
let readerSpent = false;
let scanSpent = false;

// The separators (`;`, `|`, `&&`, a newline, `(` …) the tokenizes of one Bash
// command may produce, across every pass (separatorSteps). A scan's work is
// mostly per segment — grouping its tokens, resolving its command, checking
// its operands — so a command cut into many short segments costs far more per
// character than one long one, which the character budgets do not see: with
// those alone, 1 MiB of `x;y|` after a `$'a'` took about 5.7 s of CPU, and
// 1 MiB of `a ` 0.6 s. With this budget each such shape is denied in at most
// 1.5 s wall at load 42, and the costliest shape left spends the character
// budget (MAX_SCAN_CHARACTERS). Every pass re-tokenizes what it reads, so a
// script a shell reads from a heredoc is charged a fixed multiple of its length,
// set by its nesting: with a reading trigger, each character of a `bash <<'EOF'`
// script is scanned about 120 times (denied from about 11,000-70,000 characters
// in the shapes measured), and about 500 inside `$( )` or a second heredoc
// (2,100-17,000). A `$( )`, `$(( ))`, `<( )` or `>( )` adds scanBashByGrammar on
// what is left, so a command holding one can be denied sooner, far sooner on a long
// `case` arm in `$( )`. #5523's readings (SHELL_READINGS) add a pass each to a command
// holding the characters it needs, so with no trigger a heredoc commit message
// of plain lines is denied from about 699,000 characters, one of `{a, b}` lines
// from about 524,000 and, with a backslash or a CR in each line, from about
// 420,000. Measured shapes, not bounds. The most any of the 1,384,856 real
// agent commands above needs is 20,043 (a 4,543-character heredoc commit message).
const MAX_SCAN_SEPARATORS = 512 * 1024;

// The separators left in the current command, set with scanBudget.
let separatorSteps = MAX_SCAN_SEPARATORS;

// The size separatorSteps was last set to (workSpent).
let separatorSize = MAX_SCAN_SEPARATORS;

// The characters and items looked at by the helpers that are linear, or that charge a budget only where their output
// grows (workSpent). It is a count for the tests and limits nothing.
let helperSteps = 0;

// Charges `n` characters read to readerSteps, or throws SCAN_BUDGET_SPENT,
// charging nothing, when that is more than is left.
function chargeReader(n) {
  if (n <= 0) return;
  if (readerSpent || n > readerSteps) {
    readerSpent = true;
    throw SCAN_BUDGET_SPENT;
  }
  readerSteps -= n;
}

// Charges `n` to scanBudget the same way.
function chargeScan(n) {
  if (scanSpent || n > scanBudget) {
    scanSpent = true;
    throw SCAN_BUDGET_SPENT;
  }
  scanBudget -= n;
}

// Charges the `n` separators a tokenize found to separatorSteps, after it has
// run, so they are charged even when they take more than is left (workSpent
// then reports more than the budget), and then throws SCAN_BUDGET_SPENT.
function chargeSeparators(n) {
  if (scanSpent) throw SCAN_BUDGET_SPENT;
  separatorSteps -= n;
  if (separatorSteps < 0) {
    scanSpent = true;
    throw SCAN_BUDGET_SPENT;
  }
}

// The texts whose tokenize overflowed the stack in the current command, per
// shell reading and heredoc reading: an `env -S` reading (#5514) that reaches
// one again, as the command a launcher word starts (#5492), throws at once
// rather than spend another pass on it. Reset with the budgets.
let overflowedTexts = new Map();

// tokenize, charged: its separators to separatorSteps, and, for a scan
// (scanCommand), `str`'s characters to scanBudget before it runs. Every
// tokenize the hook runs on a Bash command goes through here, so its work on
// the command is bounded as a whole. The others — the debugger-spawn check, the
// exemption's read-only check and a process substitution's first segment —
// charge separators only: their cost is per segment, a tokenize alone is cheap
// per character, and they read text the scan has already charged. Under a
// splitting `env -S` reading the debugger-spawn check charges characters as well
// (#5514): it recurses into `eval` and shell bodies once per reading.
function tokenizeCharged(str, reading, chargeCharacters = false) {
  const key = `${reading}|${heredocBodiesSkippedInSpans}|${heredocTagsAsWords}|${heredocBraceTags}|${orphanBodies}|${furtherReading}|${subscriptJoins}|${namedFdBeforeAmp}|${dollarRunsBlind}`;
  if (overflowedTexts.has(key) && overflowedTexts.get(key).has(str)) throw new RangeError('tokenize overflowed on this text before');
  if (chargeCharacters) chargeScan(str.length);
  let result;
  try {
    result = tokenize(str, reading);
  } catch (e) {
    if (e instanceof RangeError) {
      if (!overflowedTexts.has(key)) overflowedTexts.set(key, new Set());
      overflowedTexts.get(key).add(str);
    }
    throw e;
  }
  let separators = 0;
  for (const t of result.tokens) if (t.kind === 'sep') separators++;
  chargeSeparators(separators);
  return result;
}

// A reader's -1 for a `${` that does not close: the text from `read` to the
// end of `str`, which the reader or one it called has read, is charged.
function unclosed(str, read) {
  chargeReader(str.length - read);
  return -1;
}
const SCAN_BUDGET_SPENT = new Error('secret read guard: scan budget spent');

// Whether `e` means a reading could not finish, rather than a parser bug. A
// git scan past MAX_SCAN_WORK (ScanLimitError) is one too, and the first is
// kept (scanLimit) so the block names it: `alias-too-complex` and the alias,
// or `command-too-complex`.
function unfinishedBy(e) {
  if (e instanceof ScanLimitError) {
    if (scanLimit === null) scanLimit = { code: e.code, text: e.target };
    return true;
  }
  return e instanceof RangeError || e === SCAN_BUDGET_SPENT;
}

// The first MAX_SCAN_WORK overrun in the current command (unfinishedBy), or
// null. findSecretRead resets it per command.
let scanLimit = null;

// Whether `e` is the stack running out: a RangeError, or the SyntaxError V8 throws
// when it compiles a regular expression for the first time with no stack left
// (`Invalid regular expression: …: Stack overflow`, or, nearest the edge,
// `…: Maximum call stack size exceeded`). The scan by grammar (#5267)
// reads deeper than the counting scans, so it can be the first to compile one there.
function stackRanOut(e) {
  return e instanceof RangeError || (e instanceof SyntaxError && /Stack overflow|Maximum call stack size exceeded/.test(e.message));
}

// The first error in a reading that was not a limit: a bug. The hook reports it
// when it has found nothing to deny (main), as one JSON line on stderr whose
// `code` is DIAGNOSTIC.READING_FAILED, so that a reading that stopped
// working does not go unseen. The other scans run on, and their denials stand;
// what that reading alone would have denied at that level is lost with it.
let readingBug = null;

// The codes of the hook's stderr diagnostics, which are not blocks: each is one
// JSON line, `{ hook, code, message }`.
const DIAGNOSTIC = Object.freeze({ READING_FAILED: 'reading-failed' });

// A word with no value to check found in a body the scan rescans, held so that
// a read later in the same pass is the block reported. Nested bodies are
// reached from several scanners, and each stops at the first hit, so it is
// held here, the one way into them, and each gets null. It denies the command
// either way, so what it costs is the name of a read only a later pass sees.
let heldNested = null;

// A body the scan rescans, at `depth`: charged its length to MAX_SCAN_WORK,
// then read each way. A plain git alias's command is rescanned at the depth
// of the git that ran it, which is 0 for a top-level git, so it comes here
// rather than through findSecretRead, whose depth 0 starts a new command.
function rescanCommand(command, depth, ctx) {
  charge(ctx, command.length);
  return readEachWay(command, depth, ctx, true);
}

// A `((` that is not `$((`, whose span the scan already closes, or a `$[`.
const ARITHMETIC_OPENER_RE = /(?<!\$)\(\(|\$\[/;

// #6116: a scan takes a shift for a heredoc. When arithmetic opens before the last `<<`, and so can hold it,
// `scan` runs once more reading it as a shift; either run's hit counts.
function scanShiftToo(command, scan) {
  const hit = scan();
  if (hit !== null) return hit;
  const may = (t) => { const l = t.lastIndexOf('<<'); return l !== -1 && ARITHMETIC_OPENER_RE.test(t.slice(0, l)); };
  if (!may(command) && !(command.includes('\\\n') && may(joinContinuations(command)))) return null;
  arithmeticReading = true;
  try {
    return scan();
  } finally {
    arithmeticReading = false;
  }
}

// The readings of `command`, then the plain scan, as described above.
// `rescan` charges each reading's tokens to MAX_SCAN_WORK (scanCommand).
function readEachWay(command, depth, ctx, rescan = false) {
  // A body nested past MAX_NESTING_DEPTH is not scanned, so it is denied, named, not allowed unread (#6136). It is held
  // like a word with no value to check: a secret read found elsewhere in the pass is still the block reported.
  if (depth > MAX_NESTING_DEPTH) {
    if (command.trim() === '') return null;
    if (heldNested === null) heldNested = { code: 'nesting-too-deep', text: '' };
    return null;
  }
  // A rescan is part of the scan that reached it, which reads the whole command both ways: run again here it would
  // double at every alias hop, and leave the rest of the outer shift reading without it.
  const scan = () => scanEachWay(command, depth, ctx, rescan);
  const hit = depth === 0 && !rescan ? scanShiftToo(command, scan) : scan();
  if (depth === 0 || hit === null || hit.code === 'secret-read') return hit;
  if (heldNested === null) heldNested = hit;
  return null;
}

// A secret read outranks a word with no value to check, so which block a
// command gets does not hang on which reading reported first. Each reading
// counts the git alias invocations it reaches from the same start, and the
// most any reading counted stands, so reading a script four ways does not
// spend MAX_ALIAS_EXPANSIONS four times.
function scanEachWay(command, depth, ctx, rescan) {
  if (inShellReading || !readsEachWay(command)) return scanCommand(command, depth, false, ctx, rescan);
  readingsRan = true;
  let unreadable = null;
  const start = ctx.aliasExpansions;
  let most = start;
  for (const shell of READINGS) {
    let hit = null;
    ctx.aliasExpansions = start;
    try {
      hit = scanCommand(command, depth, shell, ctx, rescan);
    } catch (e) {
      // These readings can reach code the plain one does not: an ANSI-C
      // reading decodes text the plain reading takes literally — a `bash -c $'…'` body whose
      // escaped quotes decode into thousands of nested `"$( )"` overflows the
      // stack in findParenClose. An error here must not cost the plain
      // reading's verdict, which is the one the guard gave before #5255; an
      // overflow, or a spent budget, still leaves the command unfinished
      // (findSecretRead).
      if (unfinishedBy(e)) scanUnfinished = true;
      else if (readingBug === null) readingBug = e;
    }
    if (hit !== null && hit.code === 'secret-read') return hit;
    if (unreadable === null) unreadable = hit;
    most = Math.max(most, ctx.aliasExpansions);
  }
  ctx.aliasExpansions = start;
  const hit = scanCommand(command, depth, false, ctx, rescan);
  ctx.aliasExpansions = Math.max(most, ctx.aliasExpansions);
  return hit || unreadable;
}

// #6132: a heredoc tag with a quote or a backslash inside a `${…}` of its own, which can hide a `}` (`<<${x#'}'}`): bash and
// zsh read the tag to its real end, the plain reading to the first `}`. A here-string (`<<<`) has no tag.
function tagBraceQuoted(text) {
  const tags = /(?<!<)<<(?!<)-?[ \t]*/g;
  while (tags.exec(text) !== null) {
    let k = tags.lastIndex;
    for (let depth = 0; k < text.length && (depth > 0 || !/[\s;&|<>()]/.test(text[k])); k++) {
      if (text[k] === '$' && text[k + 1] === '{') { depth++; k++; }
      else if (depth > 0 && text[k] === '}') depth--;
      else if (depth > 0 && /['"\\]/.test(text[k])) return true;
    }
    tags.lastIndex = k;
  }
  return false;
}

// Whether `command` holds a form the readings are for (findSecretRead).
function readsEachWay(command) {
  const joined = command.includes('\\\n') ? command.replace(/\\\n/g, '') : command;
  return joined.includes("$'") || joined.includes('$"') || joined.includes('$${') || joined.includes('$$(')
    // zsh's arithmetic holding a quote (zshMathEnd): `$[`, `$((` and `((`.
    || ((joined.includes('"') || joined.includes("'")) && (joined.includes('((') || joined.includes('$[')))
    || quotedBraceHoldsQuote(joined)
    || tagBraceQuoted(joined);
}

// Whether a `${` after a `"` holds a quote before its `}` (#5492): the plain
// reading does not read a `${…}` in double quotes, so that quote ends or opens
// a quoted run where the shell's does not (`echo "${x-"'"}"; cat .env; echo "'"`).
// One pass: the latest `${` not closed by a `}` stands for every earlier one.
function quotedBraceHoldsQuote(text) {
  if (!text.includes('${')) return false;
  let afterQuote = false;
  let open = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '$' && text[i + 1] === '{') {
      open = open || afterQuote;
      i++;
    } else if (c === '}') {
      open = false;
    } else if (c === '"' || c === "'") {
      if (open) return true;
      if (c === '"') afterQuote = true;
    }
  }
  return false;
}

// A Bash block for a read of the secret file `text` names.
function secretRead(text) {
  return { code: 'secret-read', text };
}

// #6282: set while a scan runs whose text, or any text it was reached from, may hand a search tool words the guard
// does not see: an expansion it does not perform (`$@`, `$1`, `$X`, `${…}`, `$( )`, backticks, zsh's `$=X`), or a
// variable that changes how the tool parses its words (GREP_OPTIONS, RIPGREP_CONFIG_PATH, POSIXLY_CORRECT), set
// anywhere in it. Such a word can be `-e KEY`, which turns the pattern into a file. A search tool then keeps no
// pattern or exclusion carve-out (nameOnlyOperandIndices). Each scan inherits it, so no rescan of a body wins the
// carve-out back, and each tests its own text too, so a body decoded or rebuilt on the way in is tested as run.
let noSearchCarveOut = false;
const UNSEEN_WORDS_RE = /`|\$[@*#?!$0-9A-Za-z_{([=~^+-]/;
const PARSING_VARS_RE = /GREP_OPTIONS|RIPGREP_CONFIG_PATH|POSIXLY_CORRECT/;

// Whether `text` names one of those variables, also when quotes or backslashes split the name (`GREP_OPT''IONS`,
// through any number of eval layers) or a brace group may build it (`GREP_OPT{X,I}ONS`). Every word a list group
// expands to keeps its piece's characters in order, so a piece holding a brace and the name as a subsequence counts;
// a `..` range makes characters of its own (`{Z..a}` holds `_`), so a piece holding one counts whatever it spells.
const PARSING_VAR_NAMES = ['GREP_OPTIONS', 'RIPGREP_CONFIG_PATH', 'POSIXLY_CORRECT'];
function namesParsingVar(text) {
  const plain = text.replace(/["'\\]/g, '');
  return PARSING_VARS_RE.test(plain) || globMaySetParsingVar(plain) || bracesMaySpell(plain, PARSING_VAR_NAMES);
}
function bracesMaySpell(plain, names) {
  if (!plain.includes('{')) return false;
  return plain.split(/\s+/).some((piece) => piece.includes('{') && (piece.includes('..') || names.some((name) => {
    let at = 0;
    for (let i = 0; i < piece.length && at < name.length; i++) if (piece[i] === name[at]) at++;
    return at === name.length;
  })));
}

// A glob can spell one too, from a file named `GREP_OPTIONS=-eKEY` here (`export GREP_O*`, `GREP_O?TIONS=-eKEY`).
// It counts where a word sets a variable: any word after `export`, `declare`, `typeset`, `readonly` or `local`,
// `env`'s words up to its command, and a word holding `=`. On the text with quotes removed, as above, so a body
// that eval or source runs later counts in the command that holds it, and a quoted glob counts too.
const SETTING_WORDS = new Set(['export', 'declare', 'typeset', 'readonly', 'local', 'read', 'printf', 'mapfile', 'readarray', 'getopts']);
function globMaySetParsingVar(plain, names = PARSING_VAR_NAMES) {
  if (!/[*?[]/.test(plain)) return false;
  let setting = false;
  let envWords = false;
  for (const word of plain.split(/[\s;&|()`]+/)) {
    if ((setting || envWords || word.includes('=')) && /[*?[]/.test(word) && globMaySpellAssignment(word, names)) return true;
    const base = lastSegment(word);
    if (SETTING_WORDS.has(base)) setting = true;
    else if (envWords && !word.startsWith('-') && !word.includes('=')) envWords = false;
    else if (canonicalName(base) === 'env') envWords = true;
  }
  return false;
}

// Whether glob `word` can match `NAME=…` for one of those names: each character matches the name's in turn (`?` and
// a bracket any one), up to its `=`, unless a `*` or a brace, which may stand for any run, comes first.
function globMaySpellAssignment(word, names) {
  return names.some((name) => {
    const target = `${name}=`;
    let j = 0;
    for (let i = 0; i < word.length && j < target.length; i++, j++) {
      const c = word[i];
      if (c === '*' || c === '{') return true;
      const close = c === '[' ? word.indexOf(']', i + 2) : -1;
      if (close !== -1) i = close;
      else if (c !== '?' && c !== target[j]) return false;
    }
    return j === target.length;
  });
}

// One reading of `command`: `reading` is false for the plain reading, or the
// shell ('bash' | 'zsh' | 'dash') whose reading it is; an ANSI-C reading
// (bash's, zsh's) uses that shell's `$'…'` values. The script's own variable
// assignments are in scope for everything it runs, nested spans included. A
// rescan's tokens are charged to MAX_SCAN_WORK (its bytes were, by
// rescanCommand); the command itself is not, as MAX_COMMAND_LENGTH bounds it.
function scanCommand(written, depth, reading, ctx, rescan) {
  // #7978: a script the scan reaches is filled as the command is (judgeBashCommand).
  if (rescan && fills !== null) {
    if (printedVariant === null) {
      // In the readings of the command as written, the fill only notes what the filled ones will have to read, and
      // changes no verdict: one that cannot finish is noted (fills.spent, which refuses a command nothing else does),
      // and the reading goes on.
      try {
        if (filled(written, 0).some((text) => text !== written)) printedSeen = true;
      } catch (e) {
        const limit = scanLimit;
        if (!unfinishedBy(e)) throw e;
        scanLimit = limit;
        fills.spent = true;
      }
    } else {
      const texts = filled(written, printedVariant);
      // The first fill, then the second; each counts the git aliases it reaches from the same start.
      const start = ctx.aliasExpansions;
      let most = start;
      let hit = null;
      for (const text of texts) {
        ctx.aliasExpansions = start;
        hit = scanCommandText(written, text, depth, reading, ctx, rescan);
        most = Math.max(most, ctx.aliasExpansions);
        if (hit !== null) break;
      }
      ctx.aliasExpansions = most;
      return hit;
    }
  }
  return scanCommandText(written, written, depth, reading, ctx, rescan);
}

// The scan of `command`, which is `written` or what a fill made of it.
function scanCommandText(written, command, depth, reading, ctx, rescan) {
  const inherited = noSearchCarveOut;
  const inheritedStdin = xargsStdinFrom;
  const inheritedHome = homeMaySet;
  const inheritedLiterals = assignedLiterals;
  // Tested with `\<newline>` removed, as the shell reads a body: `"$\<newline>@"` is `"$@"`.
  const joined = command.includes('\\\n') ? command.replace(/\\\n/g, '') : command;
  const plain = joined.replace(/["'\\]/g, '');
  // A brace group can build the name as well (`export HO{M,}ME=-e`, #6408 Major 3).
  homeMaySet = inheritedHome || plain.includes('HOME') || globMaySetParsingVar(plain, ['HOME']) || bracesMaySpell(plain, ['HOME']);
  const unseenAt = inherited ? 0 : unseenWordsAt(command, joined);
  // The bodies it holds are scanned under the whole text's verdict; its segments by unseenAt (scanScript).
  noSearchCarveOut = unseenAt >= 0;
  const saved = ctx.shellVars;
  try {
    // #6584: a substitution body is tokenized with its span's heredoc reading (tokenizingSpanBody).
    tokenizingSpanBody = spanBodies.has(written);
    let tokenized;
    try {
      tokenized = tokenizeCharged(command, reading, true);
    } finally {
      tokenizingSpanBody = false;
    }
    if (rescan) charge(ctx, TOKEN_WORK * tokenized.tokens.length);
    ctx.shellVars = shellVarFrame(saved, scriptAssignments(tokenized.tokens, reading, ctx, depth));
    // The whole command, not a rescan, which is also at depth 0 behind a plain git alias.
    const lone = depth === 0 && !rescan && LONE_SCRIPT_COMMAND_RE.test(command);
    return scanScript(tokenized, depth, reading, ctx, unseenAt, joined, lone);
  } finally {
    ctx.shellVars = saved;
    noSearchCarveOut = inherited;
    xargsStdinFrom = inheritedStdin;
    homeMaySet = inheritedHome;
    assignedLiterals = inheritedLiterals;
    assignedRefs = 'split';
  }
}

// #6282: set while a scan runs whose text, or any text it was reached from, may set HOME (`HOME=-eKEY`), which
// makes `~/…` a word the guard does not see (expansionMayShift).
let homeMaySet = false;

// #6282: whether the command sets a variable that changes how a search tool parses its words, or an alias (`alias
// grep='grep -eKEY'`): in a word of a segment, as the reading decodes it, other than a search tool's operands, which
// a pattern naming one sets nothing in (`grep -rn POSIXLY_CORRECT`); and anywhere in `rereadText`, the text of a
// command an eval, source or `.` re-reads (`eval 'export GREP_O*'; grep .env`), else null.
function setsParsingWords(heads, bySeg, maxSeg, rereadText) {
  if (rereadText !== null && (namesParsingVar(rereadText) || ALIAS_RE.test(rereadText.replace(/["'\\]/g, ''))
    || allexportIn(rereadText.replace(/["'\\]/g, '')))) return true;
  for (let s = 0; s <= maxSeg; s++) {
    const head = heads[s];
    if (head === null) continue;
    const set = head.cmd !== null && head.cmd.base === 'builtin' && head.cmd.operands.length > 0 && head.cmd.operands[0].text === 'set'
      ? head.cmd.operands.slice(1) : head.cmd !== null && head.cmd.base === 'set' ? head.cmd.operands : null;
    if (set !== null && setsAllexport(set)) return true;
    let words = commandWords(bySeg.get(s) || []).map((w) => w.text);
    if (head.cmd !== null && SEARCH_TOOLS.has(head.cmd.base)) words = words.slice(0, words.length - head.cmd.operands.length);
    const text = words.join(' ');
    if (namesParsingVar(text) || ALIAS_RE.test(text)) return true;
  }
  return false;
}

// Whether `text` is one word of option letters with `letter` among them, led by one of `signs`.
function isOptionCluster(text, signs, letter) {
  if (text.length < 2 || !signs.includes(text[0])) return false;
  let held = false;
  let at = 1;
  for (; at < text.length; at++) {
    const code = text.charCodeAt(at) | 32;
    if (code < 97 || code > 122) break;
    if (text[at] === letter) held = true;
  }
  helperSteps += at;
  return held && at === text.length;
}

const WORD_PATH_CHAR = /[\w./-]/;

// `set -a` / `set -o allexport` exports every variable set after it, so a parsing variable `read` or a glob sets
// reaches the tool: withdrawn outright (any `a` in a short-option cluster, either sign, or `-o a…`).
// Whether `set` with `-a` or `-o a…` stands in `text`, a command that is read again: `set`, not part of a longer word,
// then on the same command (no `;`, `&`, `|` or newline between) such an option word. One pass over the text.
function allexportIn(text) {
  const space = (at) => /\s/.test(text[at]);
  // Whether the option starts at `q`.
  const optionAt = (q) => {
    if (text[q] !== '-' && text[q] !== '+') return false;
    let at = q + 1;
    let held = false;
    for (; /^[A-Za-z]$/.test(text[at] ?? ''); at++) if (text[at] === 'a') held = true;
    helperSteps += at - q;
    if (held && !WORD_PATH_CHAR.test(text[at] ?? '')) return true;
    if (text[q + 1] !== 'o' || q + 2 >= text.length || !space(q + 2)) return false;
    let value = q + 2;
    while (value < text.length && space(value)) value++;
    if (text[value] !== 'a') return false;
    let end = value + 1;
    while (/^\w$/.test(text[end] ?? '')) end++;
    helperSteps += end - q;
    return !WORD_PATH_CHAR.test(text[end] ?? '');
  };
  // `open`: a `set` earlier whose command still goes on before the blank in front of the word at `q`.
  let open = false;
  // Where the run of blanks in front of `q` starts.
  let blanks = -1;
  for (let q = 1; q < text.length; q++) {
    helperSteps++;
    if (!space(q - 1)) {
      blanks = -1;
      if (';&|'.includes(text[q - 1])) open = false;
      continue;
    }
    if (blanks === -1) blanks = q - 1;
    const first = !space(q) && blanks >= 3 && text.startsWith('set', blanks - 3)
      && !(blanks > 3 && WORD_PATH_CHAR.test(text[blanks - 4]));
    if ((open || first) && optionAt(q)) return true;
    if (text[q - 1] === '\n') open = false;
    if (first) open = true;
  }
  return false;
}
function setsAllexport(operands) {
  return operands.some((w, k) => isOptionCluster(w.text, '-+', 'a')
    || (/^[-+]o$/.test(w.text) && k + 1 < operands.length && operands[k + 1].text.startsWith('a')));
}

// Whether a segment's command is eval, source or `.` (also behind reserved words or `builtin`), or defines a function;
// with `bases`, one of those.
function rereadsText(heads, bases = DEFINING_BASES) {
  return heads.some((head) => head !== null && (head.reserved.some((w) => bases.has(w)) || (head.cmd !== null
    && (bases.has(head.cmd.base) || (head.cmd.base === 'builtin' && head.cmd.operands.length > 0
      && bases.has(head.cmd.operands[0].text))))));
}
const SOURCING_BASES = new Set(['source', '.', 'eval', 'trap']);

// Whether a mapfile or readarray at a command's place (also behind `builtin`) has a `-C` callback, which runs text the
// guard does not see as it reads (second security review of #6408).
function runsMapfileCallback(heads) {
  return heads.some((head) => {
    if (head === null || head.cmd === null) return false;
    const words = head.cmd.base === 'builtin' ? head.cmd.operands.map((w) => w.text) : [head.cmd.base, ...head.cmd.operands.map((w) => w.text)];
    return (words[0] === 'mapfile' || words[0] === 'readarray') && words.slice(1).some((w) => /^-[A-Za-z]*C/.test(w));
  });
}

// #6282: where in `command` the first word the guard does not see may come from, or -1 for nowhere: an expansion
// outside single quotes, which keep a `$` literal (`grep '$HOME'`). 0, the whole command, unless the text is plain
// enough to place it: no heredoc, comment, dollar-quote, `$( )`, backtick, `<( )` or line continuation. scanScript
// then takes 0 too when a command runs words again (runsWordsAgain), where an expansion after the search tool, or
// one a single quote keeps literal here, reaches it.
const ALIAS_RE = /(?<![\w./-])alias(?![\w./-])/;
// unseenWordsAt's answer when every `$` is inside single quotes: nowhere, unless the command runs words again.
const LITERAL_DOLLAR_ONLY = -2;
function unseenWordsAt(command, joined) {
  if (!UNSEEN_WORDS_RE.test(joined)) return -1;
  if (joined !== command || /<<|#|`|\$['"(]|[<>]\(/.test(command)) return 0;
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
    } else if (ch === '\\') {
      i++;
    } else if (ch === quote) {
      quote = '';
    } else if (quote === '' && (ch === "'" || ch === '"')) {
      quote = ch;
    } else if (ch === '$' && UNSEEN_WORDS_RE.test(command.slice(i, i + 2))) {
      return i;
    }
  }
  return LITERAL_DOLLAR_ONLY;
}

// #6282: the stdin of the segment the scan is in (segmentStdin), which an xargs there reads its words from, and the
// shell, group or function it runs inherits (`sh -c 'xargs cat' < list`, `{ xargs cat; } <<< .env`); else null.
// It is held lazily (lazyStdin): resolvedStdin builds it when an xargs reads it.
let xargsStdinFrom = null;
// A stdin built at its first read, then kept; resolvedStdin gives the stdin itself for either kind.
const lazyStdin = (build) => ({ build, done: false, value: null });
const resolvedStdin = (stdin) => {
  if (stdin === null || stdin.build === undefined) return stdin;
  if (!stdin.done) {
    stdin.value = stdin.build();
    stdin.done = true;
  }
  return stdin.value;
};
const NO_STDIN = { texts: [], unseen: null };
const OPENING_WORDS = new Set(['while', 'until', 'for', 'select', 'if', 'case']);
const CLOSING_WORDS = new Set(['done', 'fi', 'esac']);
// Reserved words a command may follow in its segment (`then xargs cat`, `! xargs cat`). Only the xargs path and the
// tests below look past them; the rest of the scan's reading of reserved words is #6138's.
const SEGMENT_LEADING_RESERVED = new Set(['!', 'if', 'elif', 'then', 'else', 'do', 'while', 'until', 'coproc']);
const RUNS_AGAIN_BASES = new Set(['for', 'while', 'until', 'select', 'function', 'trap', 'eval', 'source', '.']);
const DEFINING_BASES = new Set(['function', 'eval', 'source', '.']);

// The command each segment runs, past leading reserved words: { reserved, cmd, words } with `reserved` the segment's
// leading reserved words, or its first word when it has none, `cmd` resolveCommand's reading of what follows them,
// `words` its commandWords and `bare` whether it has no reserved word, so `cmd` is the segment's own reading; null for
// a segment with no words.
// Where the command starts past a segment's leading reserved words: `time`, its `-p` and one `--`, the reserved words that
// lead a command (SEGMENT_LEADING_RESERVED), and `for NAME do` / `select NAME do`, whose body this segment holds.
// { at, word }: the index past them and the reserved word last skipped; null when no reserved word leads it, so a
// bare segment (`time` alone included) keeps its one reading. Quoted or escaped words are no reserved words.
function pastLeadingKeywords(words) {
  let i = 0;
  let word = null;
  const plain = (k) => k < words.length && plainWord(words[k]);
  for (;;) {
    if (plain(i) && words[i].text === 'time') {
      i++;
      while (plain(i) && words[i].text === '-p') i++;
      if (plain(i) && words[i].text === '--') i++;
    } else if (plain(i) && SEGMENT_LEADING_RESERVED.has(words[i].text)) {
      word = words[i++].text;
    } else if (plain(i) && (words[i].text === 'for' || words[i].text === 'select') && plain(i + 2) && words[i + 2].text === 'do') {
      word = 'do';
      i += 3;
    } else {
      break;
    }
  }
  return word === null || i >= words.length ? null : { at: i, word };
}

function segmentHeads(bySeg, maxSeg) {
  const heads = [];
  for (let s = 0; s <= maxSeg; s++) {
    const words = commandWords(bySeg.get(s) || []);
    if (words.length === 0) {
      heads.push(null);
      continue;
    }
    const reserved = [words[0].text];
    let k = 0;
    while (k < words.length && SEGMENT_LEADING_RESERVED.has(words[k].text)) {
      if (k > 0) reserved.push(words[k].text);
      k++;
    }
    heads.push({ reserved, cmd: resolveCommand(k === 0 ? words : words.slice(k)), words, bare: k === 0 });
  }
  return heads;
}

// #6282: whether a command runs words again, at a command's place: a loop, a function, `trap`, eval, source or `.`
// (also behind `builtin`), or `set -…`.
function runsWordsAgain(heads, tokens) {
  return definesFunction(tokens) || heads.some((head) => head !== null && (head.reserved.some((w) => RUNS_AGAIN_BASES.has(w))
    || (head.cmd !== null && (RUNS_AGAIN_BASES.has(head.cmd.base) || (head.cmd.base === 'builtin' && head.cmd.operands.length > 0
      && RUNS_AGAIN_BASES.has(head.cmd.operands[0].text)) || (head.cmd.base === 'set' && head.cmd.operands.length > 0
      && head.cmd.operands[0].text.startsWith('-')) || (head.cmd.base === 'builtin' && head.cmd.operands.length > 1
      && head.cmd.operands[0].text === 'set' && head.cmd.operands[1].text.startsWith('-'))))));
}

// The names of the functions the tokens define: a word followed by `(` and `)`, or the word after `function`.
function functionNames(tokens, heads) {
  const names = new Set();
  for (let k = 0; k + 2 < tokens.length; k++) {
    if (tokens[k].kind === 'word' && tokens[k + 1].kind === 'sep' && tokens[k + 1].text === '('
      && tokens[k + 2].kind === 'sep' && tokens[k + 2].text === ')') names.add(tokens[k].text);
  }
  for (const head of heads) {
    if (head !== null && head.cmd !== null && head.cmd.base === 'function' && head.cmd.operands.length > 0) names.add(head.cmd.operands[0].text);
  }
  return names;
}

// Whether the tokens define a function with a word followed by `(` and `)`; `function f` is a head (RUNS_AGAIN_BASES).
function definesFunction(tokens) {
  for (let k = 0; k + 2 < tokens.length; k++) {
    if (tokens[k].kind === 'word' && tokens[k + 1].kind === 'sep' && tokens[k + 1].text === '('
      && tokens[k + 2].kind === 'sep' && tokens[k + 2].text === ')') return true;
  }
  return false;
}

// The separators that end a command for good: what follows one cannot supply the words of the command before it.
const LIST_SEPS = new Set([';', '\n', '&&', '||', '&']);

// A map from segment number to value, for the numbers tokenize gives out: 0 up, each one used. An array holds them,
// so grouping a long command's tokens, done again in every reading of it, hashes nothing (#5492). A skipped number is
// a hole, not a stored `undefined`: it takes no write, and a value of undefined counts as set, as in a Map.
class SegmentMap {
  constructor() {
    this.slots = [];
  }

  has(seg) {
    return seg in this.slots;
  }

  get(seg) {
    return this.slots[seg];
  }

  set(seg, value) {
    this.slots[seg] = value;
    return this;
  }

  // The segments holding a value, in order, as a Map's keys() gives those set in order.
  * keys() {
    for (let seg = 0; seg < this.slots.length; seg++) if (seg in this.slots) yield seg;
  }
}

// The scan of `command` itself (scanCommand). A segment keeps the search carve-out only when the command's first
// unseen word (unseenAt) lies after the list separator that ends it (`grep …; echo $?`).
function scanScript({ tokens, nested, unreadable }, depth, reading, ctx, unseenAt, joined, lone) {
  const scriptScope = ctx.shellVars;
  let budgetHit = null;
  if (!homeMaySet && tokens.some((t) => t.kind === 'word' && t.text.includes('HOME'))) homeMaySet = true;
  // Where each segment's list ends, read only when an unseen word lies past the start.
  const segEnd = new Map();
  let open = [];
  for (let k = 0; unseenAt > 0 && k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind !== 'sep') continue;
    open.push(t.seg);
    if (!LIST_SEPS.has(t.text)) continue;
    for (const seg of open) segEnd.set(seg, t.at);
    open = [];
  }

  // Group by seg, not separator order: heredoc tokens carry their `<<`
  // segment's seg and must reach the shell even though a data heredoc sits
  // between other separators. Heredocs are kept OUT of `words` so a data body
  // is never operand-checked (`cat <<EOF\n.env\nEOF` stays allowed).
  const bySeg = new SegmentMap();
  const heredocsBySeg = new Map();
  const sepAfter = new SegmentMap();
  const writtenInto = new Set();
  let maxSeg = 0;
  for (const t of tokens) {
    if (t.seg > maxSeg) maxSeg = t.seg;
    if (t.procsub !== undefined && t.text.startsWith('>(')) writtenInto.add(t.procsub);
    if (t.kind === 'sep') {
      sepAfter.set(t.seg, t.text);
    } else if (t.kind === 'heredoc') {
      if (!heredocsBySeg.has(t.seg)) heredocsBySeg.set(t.seg, []);
      heredocsBySeg.get(t.seg).push(t);
    } else {
      if (!bySeg.has(t.seg)) bySeg.set(t.seg, []);
      bySeg.get(t.seg).push(t);
    }
  }

  heredocBodiesBySegMap.set(bySeg, heredocsBySeg);
  const heads = segmentHeads(bySeg, maxSeg);
  assignedLiterals = withAssignedLiterals(assignedLiterals, heads);
  const rereads = rereadsText(heads);
  // A file that source or `.` runs is text the guard does not see, which may set a parsing variable with no `$` in
  // the command (`. ./x.sh; grep .env y`, #6408 Minor 1); so may one an eval's text sources, and the eval body's own
  // scan cannot hand its withdrawal back to this one (`eval '. ./x.sh'; grep .env y`); and so may a trap's or a mapfile
  // callback's text, which run before the search with no `$` either (`trap '. ./x.sh' DEBUG`).
  if (unseenAt !== 0 && (rereadsText(heads, SOURCING_BASES) || runsMapfileCallback(heads) || setsParsingWords(heads, bySeg, maxSeg, rereads ? joined : null)
    || ((unseenAt > 0 || unseenAt === LITERAL_DOLLAR_ONLY) && runsWordsAgain(heads, tokens)))) {
    unseenAt = 0;
    noSearchCarveOut = true;
  }

  // The stdin model (#6282) is built at the first xargs that reads it, here or in a body or shell this scan reaches:
  // most commands run no xargs, and every reading of a long one would build it for each of its segments.
  const inheritedStdin = xargsStdinFrom;
  let model = null;
  const stdinModel = () => {
    if (model !== null) return model;
    const stdinCtx = { bySeg, sepAfter, maxSeg, piped: new Map(), compoundOut: new Map(), own: new Map(), functions: functionNames(tokens, heads), ...pipeLinks(bySeg, sepAfter, maxSeg) };
    stdinCtx.compounds = compoundRanges(tokens, maxSeg, heads);
    // What a stage with no redirect or pipe of its own reads: what the scan inherits, or a group's, loop's or exec's.
    const ambient = [resolvedStdin(inheritedStdin)];
    for (const r of stdinCtx.compounds.ranges) {
      const own = ownStdin(r.redirectSeg, stdinCtx);
      if (own !== null) ambient.push(own);
    }
    stdinCtx.ambient = mergedStdin(ambient);
    model = { stdinCtx, groupStdin: groupStdins(stdinCtx, tokens, heads, rereads, joined) };
    return model;
  };

  // A `$( )` or `<( )` body runs with the stdin of the command it is in, which one is not known here, so with every
  // segment's together; a `>( )` body reads what its command writes into it, which is not rendered.
  const nestedStdin = lazyStdin(() => {
    const { stdinCtx } = stdinModel();
    const segmentStdins = [resolvedStdin(inheritedStdin)];
    for (let s = 0; s <= maxSeg; s++) {
      const stdin = ownStdin(s, stdinCtx) || pipedStdin(s, stdinCtx);
      if (stdin !== null) segmentStdins.push(stdin);
    }
    return mergedStdin(segmentStdins);
  });
  for (const sub of nested) {
    spanBodies.add(sub); // #6584: a substitution body, read by its span's shell
    xargsStdinFrom = writtenInto.has(sub) ? unseenStdin('>( )') : nestedStdin;
    const hit = findSecretRead(sub, depth + 1, ctx);
    if (hit) return hit;
  }
  // #6650: with such a variable or an alias set, an assigned name in a search tool's pattern slot may name a file.
  const setsParsing = assignedLiterals.size > 0 && setsParsingWords(heads, bySeg, maxSeg, rereads ? joined : null);
  for (let s = 0; s <= maxSeg; s++) {
    const segTokens = bySeg.get(s);
    if (!segTokens) continue;
    xargsStdinFrom = lazyStdin(() => {
      const { stdinCtx, groupStdin } = stdinModel();
      return segmentStdin(s, stdinCtx, groupStdin.get(s) || resolvedStdin(inheritedStdin));
    });
    // A `(` right after the words (`grep .env @(-e*)`, `+(…)`, `!(…)`, `(…)`): an extglob may expand into options.
    noSearchCarveOut = unseenAt === 0 || (unseenAt > 0 && !(segEnd.get(s) <= unseenAt)) || sepAfter.get(s) === '(';

    const words = [];
    const hereStrings = [];
    for (let k = 0; k < segTokens.length; k++) {
      const t = segTokens[k];
      if (t.kind === 'op') {
        if (t.dup) continue;
        const target = segTokens[k + 1];
        if (target && target.kind === 'word') {
          k++;
          assignedRefs = wordRefs(target);
          if (t.text.endsWith('<<<')) hereStrings.push(target.text); // stdin data for a shell
          // Input redirects are reads regardless of the command's exemption.
          else if (t.read && (namesSecretOperand(target.text) || paramVariantsMatch(target.text, namesSecretOperand) !== null)) return secretRead(target.text);
          else if (t.read && target.braceAlts !== undefined) {
            const alt = target.braceAlts.find(namesSecretVariant);
            if (alt !== undefined) return secretRead(alt);
          }
          assignedRefs = 'split';
        }
        continue;
      }
      words.push(t);
    }
    if (!words.length) continue;

    const startupWords = startupFileInWords(words);
    if (startupWords !== null) return secretRead(startupWords);
    // Usually one reading; two where `time` took assignments, the earlier one first (commandReadings). With no
    // reserved word in front and the same words (commandWords drops a `{name}` fd word, these keep it), the last is
    // the one segmentHeads read, so it is not resolved again.
    const head = heads[s];
    const sameHead = head !== null && head.bare && head.words.length === words.length;
    const readings = commandReadings(words, true, sameHead ? head.cmd : undefined);
    const keyword = pastLeadingKeywords(words);
    const inner = keyword === null ? null : resolveCommand(words.slice(keyword.at));
    // #6142: a brace word past the budget stands only where its command judges it by name: the command past the
    // leading reserved words, or the last reading when none leads it. An assignment prefix there is a value bash
    // does not expand (`then X={1..100} make`), as tokenize reads one that starts the segment.
    if (budgetHit === null) {
      const placed = inner !== null ? inner : readings[readings.length - 1];
      const from = inner !== null ? keyword.at : 0;
      let to = from;
      while (inner !== null && to < words.length && plainWord(words[to]) && ASSIGNMENT_RE.test(words[to].text)) to++;
      const over = words.find((w, k) => w.braceOverBudget && (k < from || k >= to) && !braceWordInPlace(w, placed));
      if (over !== undefined) budgetHit = { code: 'glob-too-complex', text: over.text };
    }
    const heredocs = heredocsBySeg.get(s) || [];
    const cmds = readings.length === 1 ? (readings[0] === null ? [] : readings) : readings.filter((cmd) => cmd !== null);
    // Past a leading reserved word (`! `, `then `, `do `, `coproc `, also after `time [-p] [--]` and in `for NAME do`) the
    // command is resolved again with those words skipped: its own assignments and `env` arguments set BASH_ENV for
    // it, so they are read there. It is read as run by the reserved word, not by its base: no shell or `source` scan
    // of its own runs behind one (#6138), so an fd value reads the stdin here whatever the command is.
    const innerBase = inner === null ? null : inner.base;
    if (inner !== null) {
      ctx.shellVars = shellVarFrame(scriptScope, inner.assigns);
      const hit = startupFileRead(inner, keyword.word, !DECLARATION_BUILTINS.has(inner.base), heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
      ctx.shellVars = scriptScope;
      if (hit) return hit;
    }
    for (const cmd of cmds) for (const file of cmd.reads) if (namesSecret(file)) return secretRead(file);
    for (const cmd of cmds) {
      const { base, operands } = cmd;
      // A prefix's variables reach this command and everything it runs.
      ctx.shellVars = shellVarFrame(scriptScope, cmd.assigns);
      // An assignment with no command after it sources nothing; `export` / `declare` themselves run no bash.
      // A declaration builtin behind a reserved word (`! BASH_ENV=/dev/stdin export X=1`) runs no bash either.
      const declares = DECLARATION_BUILTINS.has(base) || (innerBase !== null && DECLARATION_BUILTINS.has(innerBase));
      const startupHit = startupFileRead(cmd, base, !declares, heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
      if (startupHit) return startupHit;

      // The command word holds a default (`${x:-cat} .env`, `time ${x:-cat .env}`): the segment is read as the script it
      // becomes when each default is expanded (#6132).
      const rawBase = cmd.word;
      if (rawBase.includes('${')) {
        const named = paramVariants(rawBase);
        if (named.overflow) return secretRead(rawBase);
        // Each variant is scanned with the operands re-quoted as one word each, as the shell hands them over.
        const quotedOperands = operands.map((w) => `'${w.text.replace(/'/g, "'\\''")}'`).join(' ');
        for (const variant of named.variants) {
          if (variant.trim() === '') continue;
          const hit = findSecretRead(`${variant} ${quotedOperands}`, depth + 1, ctx);
          if (hit) return hit;
        }
        // A shell or xargs named by the default takes the segment's heredocs, here-strings and piped text as its input.
        for (const variant of named.variants) {
          const inner = resolveCommand([...variant.split(/\s+/).filter(Boolean).map((text) => ({ text })), ...operands]);
          let found = null;
          if (inner && SHELL_INTERPRETERS.has(inner.base)) found = scanShellInterpreter(inner.operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
          else if (inner && inner.base === 'xargs') {
            found = scanXargsPipe(inner.operands, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings)
              || scanXargsPipeWords(inner.operands, s, bySeg, sepAfter, depth, reading, ctx);
          }
          if (found) return found;
        }
      }

      // eval concatenates ALL its operands and runs the result.
      if (base === 'eval') {
        const hit = scanEval(operands, depth, ctx);
        if (hit) return hit;
        continue;
      }

      // `source` / `.` reads a file (or a process-substitution script).
      if (base === 'source' || base === '.') {
        const hit = scanSource(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
        continue;
      }

      // `builtin` runs `source`, `.` and `eval` as they run unprefixed (#5492). It is not a wrapper: `builtin echo
      // .env` is still the unknown command `builtin`, whose operands are checked below.
      if (base === 'builtin') {
        const rest = operands.length && operands[0].text === '--' ? operands.slice(1) : operands;
        const name = rest.length ? rest[0].text : '';
        const hit = name === 'eval' ? scanEval(rest.slice(1), depth, ctx)
          : name === 'source' || name === '.' ? scanSource(rest.slice(1), heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx)
            : null;
        if (hit) return hit;
      }

      // xargs turns stdin file names into a sub-command's operands, also behind a reserved word (`then xargs cat`).
      const xargsCmd = base === 'xargs' ? cmd : heads[s] !== null && heads[s].cmd !== null && heads[s].cmd.base === 'xargs' ? heads[s].cmd : null;
      if (xargsCmd !== null) {
        const hit = scanXargsPipe(xargsCmd.operands, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings)
          || scanXargsPipeWords(xargsCmd.operands, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
        // `.env` given to xargs itself (`xargs -a .env cat`) is an ordinary
        // operand — fall through to the operand check below.
      }

      // find's -exec/-execdir/-ok/-okdir actions run a command; a shell given a script is read like any other (#6114).
      if (base === 'find') {
        const hit = scanFindActions(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
      }

      // GNU parallel and its `sem` alias run the command they are given (#6419).
      if (base === 'parallel' || base === 'sem') {
        const hit = scanParallel(operands, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
      }

      // procps watch joins its operands with spaces and runs the result through `sh -c` (#6114).
      if (base === 'watch') {
        const hit = scanWatch(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
      }

      if (SHELL_INTERPRETERS.has(base)) {
        const hit = scanShellInterpreter(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
        // `bash .env` (file mode) is caught by the operand check below.
      }

      // Git runs commands from -c values, aliases, options and URLs (#5045, #5492).
      if (base === 'git') {
        const hit = scanGitInvocation(operands, depth, ctx);
        if (hit) return hit;
      }

      // ssh runs ProxyCommand-style -o values locally (#5492).
      if (SSH_CLIENTS.has(base)) {
        for (const [label, script] of sshOptionScripts(base, operands)) {
          const hit = via(`${base} ${label}`, findSecretRead(script, depth + 1, ctx));
          if (hit) return hit;
        }
      }

      // npx and `npm exec` / `npm x` run a `-c` / `--call` value through a shell, and npm runs other config values
      // as commands, from its options or the environment (#5492).
      if (NPM_RUNNERS.has(base)) {
        for (const script of npmCallScripts(operands, ctx)) {
          const hit = via(`${base} --call`, findSecretRead(script, depth + 1, ctx));
          if (hit) return hit;
        }
      }

      // pnpm exec / dlx in shell mode and yarn exec run their words through a shell (#5492).
      if (PNPM_RUNNERS.has(base) || YARN_RUNNERS.has(base)) {
        for (const script of packageRunnerScripts(base, operands)) {
          const hit = via(`${base} exec`, findSecretRead(script, depth + 1, ctx));
          if (hit) return hit;
        }
      }

      // dd reads the file its `if=` operand names (#5492); every operand is still checked below.
      if (DD_NAMES.has(base)) {
        for (const w of operands) if (ddInputNamesSecret(w.text)) return secretRead(w.text);
      }

      // `gh api -F key=@.env` and httpie request items read the file named after `@` (#5825).
      const requestCommand = SHELL_KEYWORDS.has(base) ? skipShellKeywords({ base, operands }) : cmd;
      const requestItem = requestItemSecretRead(requestCommand.base, requestCommand.operands);
      if (requestItem !== null) return secretRead(requestItem);

      const opened = optionSecretRead(base, operands);
      if (opened !== null) return secretRead(opened);
      if (NON_READING_COMMANDS.has(base)) continue;

      const nameOnly = nameOnlyOperandIndices(base, operands);
      const script = lone ? scriptIndex(base, operands) : -1;
      // #6650: an assigned `$x` withdraws the carve-out above, but its value in the pattern slot is still a pattern.
      // Asked only when the command assigns a name: nothing else reads it, and every segment would build a set.
      let patterns = NO_PATTERNS;
      if (assignedLiterals.size > 0 && !setsParsing && SEARCH_TOOLS.has(base) && sepAfter.get(s) !== '(') {
        const found = searchOperandIndices(SEARCH_TOOLS.get(base), operands);
        if (!expansionMayShift(operands, found)) patterns = found;
      }
      for (let k = 0; k < operands.length; k++) {
        if (nameOnly.has(k)) continue;
        assignedRefs = patterns.has(k) ? 'none' : wordRefs(operands[k]);
        const word = k === script ? withoutScriptPattern(base, operands[k].text) : operands[k].text;
        const named = operandSecretMatch(word);
        if (named !== null) return secretRead(named[0] !== '@' && curlOperandOpensSecret(base, operands, k) ? curlOpened : named);
        if (curlOperandOpensSecret(base, operands, k)) return secretRead(curlOpened);
      }
      assignedRefs = 'split';

      // Only the reading that resolved the command, with every assignment `time` took in scope, starts what its
      // operands name (#5492). The earlier one is kept so a command blocked before stays blocked, and the hook
      // before #5492 never read launcher operands; started there, they would run without those assignments, and
      // both readings starting each would double the work at every `time` stage.
      if (cmd === cmds[cmds.length - 1] && readsLauncherOperands(base)) {
        const hit = scanLauncherOperands(base, operands, nameOnly, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
        if (hit) return hit;
      }
    }
  }
  // No secret read found; a `$'…'` word with no value to check, or a word past the brace budget that is not
  // in place (braceWordInPlace), still denies.
  return unreadable || budgetHit;
}

// eval's operands, past bash's optional `--` (#5492), joined and read as a script.
function scanEval(operands, depth, ctx) {
  const joined = operands.slice(operands.length && operands[0].text === '--' ? 1 : 0);
  return findSecretReadWithDefaults(joined.map((w) => w.text).join(' '), depth + 1, ctx);
}

// `source` / `.`: a `<( )` operand's script, every other operand as a file it reads, and for an fd path its stdin.
function scanSource(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx) {
  for (const w of operands) {
    if (w.procsub !== undefined) {
      for (const src of reconstructedProcsubs(w.procsub, reading, ctx)) {
        const hit = findSecretReadWithDefaults(src, depth + 1, ctx);
        if (hit) return hit;
      }
    } else if (operandNamesSecret(w.text)) return secretRead(w.text);
  }
  // `source /dev/stdin` runs its stdin, as a shell in stdin mode does (#5492), and `source /dev/fd/3` fd 3.
  if (isFdPath(sourcedFile(operands.map((w) => w.text)))) return scanShellStdin(heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
  return null;
}

// Commands with a rule of their own for what they launch (GNU `parallel` too, #6419), which scanLauncherOperands
// leaves to that rule; and the reserved words and `coproc` of #6138, whose command the further reading (#5779)
// resolves instead.
const LAUNCHING_BASES = new Set(['git', ...SSH_CLIENTS, ...SHELL_INTERPRETERS, 'eval', 'source', '.', 'xargs',
  'find', 'watch', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', 'coproc', 'parallel']);
// Operand words that start a command when another command runs them (#5492): git, a shell and an ssh client by
// their last path segment, and eval, xargs, find, watch, dd and the wrappers only as the bare word or an absolute
// path (bareLauncherName), so a relative path or URL ending in one (`packages/watch`, `https://x/eval`) starts nothing.
const WRAPPER_WORDS = [...WRAPPERS.keys()];
const LAUNCHER_WORDS = new Set(['eval', 'xargs', 'find', 'watch', 'dd', ...WRAPPER_WORDS]);
function isLauncherWord(text) {
  const name = programName(text);
  return name === 'git' || SSH_CLIENTS.has(name) || SHELL_INTERPRETERS.has(name)
    || NPM_RUNNERS.has(name) || PNPM_RUNNERS.has(name) || YARN_RUNNERS.has(name) || LAUNCHER_WORDS.has(bareLauncherName(text));
}

// The name a bare-only launcher word is matched by: the word, or an absolute path's last segment (`/usr/bin/env`,
// #5492); a relative path (`packages/watch`) keeps its slash and matches nothing.
function bareLauncherName(text) {
  return text.startsWith('/') || !/[\\/]/.test(text) ? programName(text) : text.toLowerCase();
}

// A command the scan has no rule for may run the command its operands name (#5492): `caffeinate git …`, `strace -f
// bash -c …`, `docker exec c sh -c …`. From each operand that is a launcher word, every occurrence, the operands from
// there on are read as the command it starts (scanLaunchedCommand), with the segment's heredocs and here-strings as
// its stdin; each is charged its length first. A name-only operand (nameOnlyOperandIndices) starts nothing and is
// left out of what is read, so its exemption holds there too (`grep -r env . --exclude=.env`). A wrapper or `dd`
// whose launched command this rule reads again (`x env y env …` launches `y`) is left to that command's rescan,
// as is a wrapper, `dd`, `xargs`, `find` or `watch` in the command an `xargs` runs (whose stdin is not the
// segment's pipe): starting each of them here too would cost exponentially many rescans. Every other launcher word
// is started here, with the segment's pipe, which a rescan does not have, and so is a re-entering one when the
// segment is piped into (the work meter bounds the extra starts).
// Under a CURL_WORD_LAUNCHERS command a curl started from the word `exec` is not scanned again: markCurlArguments has
// read which of the segment's words are its arguments, and there `exec` may be a subcommand or a package, not the
// shell's `exec` (`docker exec curl grep 'x@.env' f`, `npm install exec curl …`, #5779). A word an `env -S` string
// made is not one of the segment's, so such a curl is scanned.
const REENTERING_WORDS = new Set(['dd', ...WRAPPER_WORDS]);
const XARGS_REENTERING_WORDS = new Set([...REENTERING_WORDS, 'xargs', 'find', 'watch']);
function scanLauncherOperands(base, operands, nameOnly, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx) {
  // Set up at the first launcher word: most commands have none.
  let covered = null;
  let piped = false;
  const cover = (cmd, words) => {
    if (cmd === null || !readsLauncherOperands(cmd.base)) return;
    for (const w of cmd.operands) if (words.has(bareLauncherName(w.text))) covered.add(w);
  };
  for (let j = 0; j < operands.length; j++) {
    if (nameOnly.has(j) || (covered !== null && covered.has(operands[j])) || !isLauncherWord(operands[j].text)) continue;
    if (covered === null) {
      covered = new Set();
      // A rescan has no pipe, so a segment piped into starts its re-entering words here too (#5492).
      const { op } = precedingOp(s, bySeg, sepAfter);
      piped = op === '|' || op === '|&';
    }
    charge(ctx, TOKEN_WORK * (operands.length - j));
    covered.add(operands[j]);
    const tail = [];
    for (let k = j; k < operands.length; k++) if (!nameOnly.has(k)) tail.push(operands[k]);
    const launched = resolveCommand(tail);
    if (!piped) cover(launched, REENTERING_WORDS);
    // The wrappers the launched command resolves through start nothing this launch does not (`x env time X=1 y …`).
    for (const w of launched === null ? [] : launched.wrappers) covered.add(w);
    if (launched !== null && launched.base === 'xargs') {
      const { subIdx } = xargsSubCommand(launched.operands);
      if (subIdx !== -1) cover(resolveCommand(launched.operands.slice(subIdx)), XARGS_REENTERING_WORDS);
    }
    const curlRead = launched !== null && bareLauncherName(operands[j].text) === 'exec' && CURL_COMMANDS.has(launched.base)
      && CURL_WORD_LAUNCHERS.has(launcherKey(base)) && holdsAll(tail, launched.operands);
    const hit = scanLaunchedCommand(tail, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings, !curlRead);
    if (hit) return hit;
  }
  return null;
}

// Whether every one of `some` is one of `words`, the same token and not only the same text.
function holdsAll(words, some) {
  const own = new Set(words);
  return some.every((w) => own.has(w));
}

// Whether scanScript runs scanLauncherOperands on a command with this base.
function readsLauncherOperands(base) {
  return base !== '' && !LAUNCHING_BASES.has(base) && !SEARCH_TOOLS.has(base) && !NON_READING_COMMANDS.has(base);
}

// ---------------------------------------------------------------------------
// gsd-debugger CLI spawn scan (#5214)
// ---------------------------------------------------------------------------

const DEBUGGER_AGENT_NAME = 'gsd-debugger';

// `gsd-debugger`, or a plugin-namespaced `<plugin>:gsd-debugger`.
function isDebuggerAgent(value) {
  return value.slice(value.lastIndexOf(':') + 1) === DEBUGGER_AGENT_NAME;
}

// Returns the `--agent` value text of a debugger launch, or null. A command
// readsEachWay flags is read the way findSecretRead reads it (#5441): under
// bash's, zsh's and dash's readings, then the plain one, and a launch any of
// them finds is the answer, so `claude --agent $'gsd-debugger'` is a launch as
// the unquoted spelling is. readsEachWay joins `\<newline>` continuations first
// (bash joins them before it reads a quote), then flags dollar-quoting (`$'`,
// `$"`), a `$${` or `$$(`, and a quote in a command that also holds `((` or
// `$[`, so `(( n = 1 )); echo "x"` is read every way too. Each body the scan
// rescans (a substitution, an `eval` operand, a `bash -c` body) comes back
// through here and picks its own readings, so
// `bash -c $'claude --agent gsd-debugger'` is decoded by the reading and then
// read again. A command readsEachWay does not flag gets the plain scan alone,
// which is the check as it was before #5441.
//
// A reading that could not finish (a stack overflow, a spent budget) does not
// cost the other readings their say: when none of them finds a launch, its
// error is thrown on, and the command is denied as `command-too-complex`
// (scanDebuggerSpawn, main), as findSecretRead denies one. Any other error in
// a reading is reported as readingBug and the scan goes on; an error in the
// plain reading is thrown as before.
function findDebuggerCliSpawn(command, depth) {
  if (!readsEachWay(command)) return findDebuggerCliSpawnUnder(command, depth, false);
  let unfinished = null;
  for (const shell of READINGS) {
    try {
      const spawn = findDebuggerCliSpawnUnder(command, depth, shell);
      if (spawn !== null) return spawn;
    } catch (e) {
      if (!unfinishedBy(e)) {
        if (readingBug === null) readingBug = e;
      } else if (unfinished === null) {
        unfinished = e;
      }
    }
  }
  const spawn = findDebuggerCliSpawnUnder(command, depth, false);
  if (spawn === null && unfinished !== null) throw unfinished;
  return spawn;
}

// #6439: bash expands `{a,b}` and `{a..z}` before `claude` reads its argv, so `claude --agent {gsd-debugger,x}` hands
// the CLI `gsd-debugger` and `claude {--agent,gsd-debugger}` hands it `--agent gsd-debugger`. Every operand is expanded
// (expandBraces, the expander the Grep glob arm uses, plus letter ranges) into the words bash would produce before the
// `--agent` scan. A quoted word is expanded too: the tokenizer drops the quote marks, so `{"gsd-debugger",x}` (which
// bash does expand) cannot be told from `"{gsd-debugger,x}"` (which it does not), and no real agent name holds a brace.
// A list too long to expand cannot be ruled out, so it counts as a launch. Returns the words, or null when too long.
const BRACE_LETTER_RANGE_RE = /\{([A-Za-z])\.\.([A-Za-z])(?:\.\.-?\d+)?\}/;

function expandOperandWord(text) {
  const range = BRACE_LETTER_RANGE_RE.exec(text);
  if (range === null) return expandBraces(text);
  // Every letter between the ends, whatever the step: a superset only ever over-denies.
  const from = range[1].charCodeAt(0);
  const to = range[2].charCodeAt(0);
  const out = [];
  for (let c = Math.min(from, to); c <= Math.max(from, to); c++) {
    const expanded = expandOperandWord(text.slice(0, range.index) + String.fromCharCode(c) + text.slice(range.index + range[0].length));
    if (expanded === null) return null;
    out.push(...expanded);
    if (out.length > MAX_GLOB_ALTERNATIVES) return null;
  }
  return out;
}

// The `--agent` value text of a debugger launch among the expanded operands, or null. The value is the next word of the
// same operand's expansion when there is one (`{--agent,x}`), otherwise any word of the next operand's expansion (the
// superset the issue asks for: `--agent {x,gsd-debugger}` is denied although bash passes only `x` as the value).
function debuggerAgentInOperands(expandedOperands) {
  for (let i = 0; i < expandedOperands.length; i++) {
    const words = expandedOperands[i];
    for (let j = 0; j < words.length; j++) {
      const text = words[j];
      if (text === '--agent') {
        const candidates = j + 1 < words.length ? [words[j + 1]] : (expandedOperands[i + 1] || []);
        const hit = candidates.find(isDebuggerAgent);
        if (hit !== undefined) return hit;
      } else if (text.startsWith('--agent=') && isDebuggerAgent(text.slice('--agent='.length))) {
        return text.slice('--agent='.length);
      }
    }
  }
  return null;
}

// One reading of findDebuggerCliSpawn: `reading` is false for the plain
// reading, or the shell whose reading it is (scanCommand). Under a splitting
// `env -S` reading the check charges its characters too: it runs once per
// reading, and uncharged it is work the readings repeat outside the command's
// budget (#5514). The first reading charges as before #5514.
function findDebuggerCliSpawnUnder(command, depth, reading) {
  const { tokens, nested } = tokenizeCharged(command, reading, envSReading.split);

  for (const sub of nested) {
    if (depth < MAX_NESTING_DEPTH) {
      const hit = findDebuggerCliSpawn(sub, depth + 1);
      if (hit) return hit;
    }
  }

  const bySeg = new Map();
  for (const t of tokens) {
    if (t.kind !== 'word' && t.kind !== 'op') continue;
    if (!bySeg.has(t.seg)) bySeg.set(t.seg, []);
    bySeg.get(t.seg).push(t);
  }

  // What `xargs` or a `find` action runs is appended and read as one more command (#6147). Its words are
  // already split, so it uses no nesting level: only an eval or a shell script inside it does.
  const runs = [...bySeg.values()];
  for (const segTokens of runs) {
    const words = [];
    for (let k = 0; k < segTokens.length; k++) {
      const t = segTokens[k];
      if (t.kind === 'op') {
        // A redirect consumes its target word; it is never the command.
        if (!t.dup && segTokens[k + 1] && segTokens[k + 1].kind === 'word') k++;
        continue;
      }
      words.push(t);
    }
    if (!words.length) continue;

    // Each reading of the command (commandReadings), the earlier first.
    for (const cmd of commandReadings(words)) {
      const { base, operands } = cmd;

      if (base === 'xargs' || base === 'find') {
        const at = base === 'xargs' ? xargsCommandIndex(operands, 0, operands.length) : -1;
        const launched = base === 'find' ? findActionCommands(operands) : at === -1 ? [] : [operands.slice(at)];
        // Charged as read, so a long `xargs xargs …` or `find -exec find …` chain ends at the work budget.
        for (const run of launched) {
          chargeReader(run.length);
          runs.push(run);
        }
        continue;
      }

      if (base === 'eval') {
        if (depth < MAX_NESTING_DEPTH) {
          const hit = findDebuggerCliSpawn(operands.map((w) => w.text).join(' '), depth + 1);
          if (hit) return hit;
        }
        continue;
      }

      if (SHELL_INTERPRETERS.has(base)) {
        for (const script of depth < MAX_NESTING_DEPTH ? shellScriptOperands(operands).scripts : []) {
          const hit = findDebuggerCliSpawn(script.text, depth + 1);
          if (hit) return hit;
        }
        continue;
      }

      if (base !== 'claude') continue;
      const expandedOperands = [];
      for (const operand of operands) {
        const expanded = expandOperandWord(operand.text);
        if (expanded === null) return operand.text;
        expandedOperands.push(expanded);
      }
      const spawnedAgent = debuggerAgentInOperands(expandedOperands);
      if (spawnedAgent !== null) return spawnedAgent;
    }
  }
  return null;
}

// bash's reading of a shell's leading options (#5492): `c` anywhere in a `-` or `+` cluster is mode c (`-xc`, `+c`),
// an `s` reads the script from stdin (`-s`, `-xs`), each `o` / `O` in one takes the next word as its value
// (`-coo a b`), a lone `+` is an option too, `--rcfile` / `--init-file` take one, any other long option takes none (`--norc`), and `--` or `-`
// ends them. `operand` is the index of the first word after them, or -1. With `oneDashLong`, a bash long option
// spelled with one dash (`-rcfile FILE`, `-norc`), which bash also takes, is read as that option, not as a cluster.
// With `longsEnd`, no long option follows a `c`, as bash takes them before every cluster: a later `--word` takes no
// value and a later `-norc` is a cluster. `from` starts the walk at a word already known to be the shell's `-c`.
const BASH_LONG_OPTIONS = new Set(['debug', 'debugger', 'dump-po-strings', 'dump-strings', 'help', 'init-file', 'login',
  'noediting', 'noprofile', 'norc', 'posix', 'pretty-print', 'protected', 'rcfile', 'restricted', 'rpm-requires',
  'verbose', 'version', 'wordexp']);
function shellOptions(operands, { oneDashLong = false, longsEnd = false, from = -1 } = {}) {
  let modeC = from !== -1;
  let stdin = false;
  for (let k = Math.max(from, 0); k < operands.length; k++) {
    const longs = !(longsEnd && modeC);
    const t = operands[k].text;
    if (t === '--' || t === '-') return { modeC, stdin, operand: k + 1 < operands.length ? k + 1 : -1 };
    if (t.startsWith('--')) {
      if (longs && SHELL_VALUE_FLAGS.has(t)) k++;
    } else if (oneDashLong && longs && t[0] === '-' && BASH_LONG_OPTIONS.has(t.slice(1))) {
      if (SHELL_VALUE_FLAGS.has(`-${t}`)) k++;
    } else if (t[0] === '-' || t[0] === '+') {
      for (let i = 1; i < t.length; i++) {
        if (t[i] === 'c') modeC = true;
        else if (t[i] === 's') stdin = true;
        else if (t[i] === 'o' || t[i] === 'O') k++;
      }
    } else {
      return { modeC, stdin, operand: k };
    }
  }
  return { modeC, stdin, operand: -1 };
}

// shellOptions's two readings of the options: as clusters, and with one-dash long options.
function shellReadings(operands) {
  return [shellOptions(operands), shellOptions(operands, { oneDashLong: true })];
}

// Whether a path may open a file descriptor (#5492), failing closed rather than following the kernel's links: past
// `.` and repeated `/` it ends in `fd/<N>`, or in `stdin`, `stdout` or `stderr` under a `dev` segment, or it holds a
// `..` segment and names `fd` or `dev` anywhere. A relative spelling counts whatever the cwd is.
const STD_STREAMS = new Set(['stdin', 'stdout', 'stderr']);
function isFdPath(text) {
  const parts = text.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..') && (text.includes('fd') || text.includes('dev'))) return true;
  const last = parts[parts.length - 1];
  if (parts[parts.length - 2] === 'fd' && /^\d+$/.test(last)) return true;
  return STD_STREAMS.has(last) && parts.slice(0, -1).includes('dev');
}

// The words a shell may run as its `-c` script, each scanned on its own: the word after the first DASH_C_RE word,
// as before (`su -c cmd user`, `su - root -c cmd`), and in mode c under shellOptions, the first word after the
// options (`bash -c -- cmd`, `bash -ce cmd -c`), when that is another word: under each of shellReadings, with the long
// options ended as bash ends them, and past the DASH_C_RE word wherever it sits (`su root -c -- cmd`, #5779).
// `scriptless` is set when any reading is in mode c with no script word, and `dashC` when the first one is in mode c,
// from a word that is not a one-dash long option (`-norc` matches DASH_C_RE, but bash reads it as `--norc`).
function shellScriptOperands(operands) {
  const scripts = [];
  let scriptless = false;
  const cIdx = operands.findIndex((w) => DASH_C_RE.test(w.text));
  if (cIdx !== -1) {
    if (cIdx + 1 < operands.length) scripts.push(operands[cIdx + 1]);
    else scriptless = true;
  }
  const readings = [...shellReadings(operands), shellOptions(operands, { oneDashLong: true, longsEnd: true })];
  if (cIdx !== -1) readings.push(shellOptions(operands, { longsEnd: true, from: cIdx }));
  for (const { modeC, operand } of readings) {
    if (modeC && operand === -1) scriptless = true;
    else if (modeC && !scripts.includes(operands[operand])) scripts.push(operands[operand]);
  }
  return { scripts, scriptless, dashC: cIdx !== -1 && !BASH_LONG_OPTIONS.has(operands[cIdx].text.slice(1)) };
}

// A shell interpreter's script comes from `-c`, a file operand, or stdin.
function scanShellInterpreter(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx) {
  // The BASH_ENV and ENV values in scope, from a prefix, env/sudo, export or declare, that the shell sources first
  // (#6445). An fd value makes the stdin a script in every mode, read once below, whichever fd it is on, as for
  // `bash /dev/fd/N`.
  const sourced = sourcedFileVars(ctx);
  if (sourced.hit) return sourced.hit;
  const { scripts, dashC } = shellScriptOperands(operands);
  for (const script of scripts) {
    const hit = findSecretReadWithDefaults(script.text, depth + 1, ctx);
    if (hit) return hit;
  }
  // Mode c: stdin is DATA (not scanned). Only the first reading of mode c stops here, as before: bash's own reading
  // adds scripts but never drops stdin mode (`bash -cx <<< '…'` has no script, and its stdin is still read).
  if (dashC) return sourced.fd ? scanShellStdin(heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx) : null;
  // Mode file, read as before (the first word that does not start with `-`, past SHELL_VALUE_FLAGS values) and
  // under shellOptions, which reads `+x` and a cluster's `o` value as options and has no file under `-s`; stdin
  // mode when either finds no file, or a file that may be an fd (`bash /dev/stdin`, `bash /dev/fd/3 3<<< …`).
  let fileTok;
  for (let m = 0; m < operands.length; m++) {
    if (SHELL_VALUE_FLAGS.has(operands[m].text)) { m++; continue; }
    if (!operands[m].text.startsWith('-')) { fileTok = operands[m]; break; }
  }
  const readings = shellReadings(operands);
  const optionToks = readings.map((o) => (o.modeC || o.stdin || o.operand === -1 ? undefined : operands[o.operand]));
  for (const tok of new Set([fileTok, ...optionToks])) {
    // Mode file: `bash <(echo 'cat .env')`; a plain file is checked as an operand.
    if (tok === undefined || tok.procsub === undefined) continue;
    for (const src of reconstructedProcsubs(tok.procsub, reading, ctx)) {
      const hit = findSecretReadWithDefaults(src, depth + 1, ctx);
      if (hit) return hit;
    }
  }
  const fromStdin = sourced.fd || !fileTok || isFdPath(fileTok.text)
    || readings.some((o, i) => !o.modeC && (!optionToks[i] || isFdPath(optionToks[i].text)));
  if (!fromStdin) return null;
  return scanShellStdin(heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
}

// bash sources the file BASH_ENV names before a non-interactive script, and sh the one ENV names when interactive
// (#6445): a value in scope among `names` naming a secret is a read. `fd` is set when a value may be an fd path
// (`BASH_ENV=/dev/stdin`), which sources the shell's stdin.
const NOTHING_SOURCED = Object.freeze({ hit: null, fd: false });
function sourcedFileVars(ctx, names = STARTUP_FILE_VARS) {
  if (ctx.shellVars === null) return NOTHING_SOURCED; // no variable in scope: every segment of most scripts
  let fd = false;
  for (const name of names) {
    for (const value of shellVarValues(ctx.shellVars, name, ctx)) {
      // Judged again for every command it reaches, so its bytes are charged each time (#5492).
      charge(ctx, value.length + GIT_ENTRY_WORK);
      const read = startupFileValueRead(value);
      if (read.secret) return { hit: secretRead(`${name}=${value}`), fd };
      fd = fd || read.fd;
    }
  }
  return { hit: null, fd };
}

// The one BASH_ENV / ENV reader for a command `cmd` (null: nothing but wrappers) run as `base`, with the scope it runs
// in already in ctx.shellVars (#6445, #5492). Two collectors feed it on purpose, and startupFileValueRead judges what
// each finds: the words as written hold what never enters the scope (a wrapper's leftover `sudo BASH_ENV=.env bash`),
// and the scope holds `+=` chains and values set on an earlier segment. BASH_ENV is inherited, so for any command
// run with it in scope, unless `sources` is false (a declaration builtin runs no bash), a value naming a secret is a
// read, and with an fd value the command's heredocs, here-strings and pipe are read as a shell's stdin, unless `base`
// is a shell or `source`, whose own stdin pass reads them.
function startupFileRead(cmd, base, sources, heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx) {
  const written = startupFileAssignment(cmd);
  if (written !== null) return secretRead(written);
  if (!sources) return null;
  const { hit, fd } = sourcedFileVars(ctx, INHERITED_STARTUP_VARS);
  if (hit || !fd || SHELL_INTERPRETERS.has(base) || base === 'source' || base === '.') return hit;
  return scanShellStdin(heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
}

// The scripts on a stdin-mode shell's stdin, or `source /dev/stdin`'s: heredoc bodies, here-strings, and what a
// piped echo/printf source writes; past a filter stage, every stage back to the producer fails closed (#5492).
function scanShellStdin(heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx) {
  for (const text of gatherTexts([...heredocs.map(heredocTexts), hereStrings])) {
    const hit = findSecretReadWithDefaults(text, depth + 1, ctx);
    if (hit) return hit;
  }
  const stages = pipeStages(s, bySeg, sepAfter, ctx, true);
  for (const src of stageScripts(stages, ctx)) {
    const hit = findSecretReadWithDefaults(src, depth + 1, ctx);
    if (hit) return hit;
  }
  for (const stage of stages) {
    const hit = stage.filtered ? mentionInStage(stage, ctx) : null;
    if (hit) return hit;
  }
  return null;
}

// What the stages piped into segment `s` write (pipeStages, through filter stages), as stageScripts reads them.
function pipedScripts(s, bySeg, sepAfter, ctx) {
  return stageScripts(pipeStages(s, bySeg, sepAfter, ctx, true), ctx);
}

// What each stage writes, as reconstructedScripts reads it; [] without a pipe. A stage is read with its redirect
// targets among its words, as before, and without them, given its heredocs and here-strings to print when it is a
// `cat` or a `tee` (#6182).
function stageScripts(stages, ctx) {
  const scripts = [];
  // As before #7979, what the second reading of a stage adds is added one time (addPrinted).
  const written = new Set();
  const again = [];
  for (const { words, cmdWords, feeds } of stages) {
    const first = gatherTexts([reconstructedScripts(words, ctx)]);
    for (const text of first) {
      written.add(text);
      scripts.push(text);
    }
    if (cmdWords.length === words.length && !feeds.heredocs.length && !feeds.hereStrings.length) continue; // read above already
    addPrinted(gatherTexts([reconstructedScripts(cmdWords, ctx, feeds)]), first, { written, scripts, again });
  }
  for (const text of again) scripts.push(text);
  // The stages come nearest first, so the written order is the reverse.
  for (const text of writtenInOrder([...stages].reverse())) scripts.push(text);
  return scripts;
}

// The scripts of what `writers`, one segment or stage each and in written order, are read to give to their reader, each
// made of two writes or more. A writer whose output goes into the next command of a pipe (`piped`) or to another place
// writes none of it. A writer to standard error may still reach the reader, and one whose input is not known may write
// nothing, so both texts are given, with and without such writers. These forms, for example, are not read in order: a
// group with its own redirect, feed or pipe; `&&`, `||`, conditions and functions that do not run; a loop body, which
// is read once; a chain of pipes without a group; `exec` redirects; `printf %d`; `cat -n`; `builtin echo`; an input
// that is copied from another descriptor. joinsAcrossWriters covers them (#7977). Neither covers: a writer that is not
// `echo`, `printf`, `cat` or `tee`; pieces in a loop list, variables, arguments or the order of functions; the order of
// traps and background commands; a file that is written and then run. The characters of each text are
// charged before the string is made.
function writtenInOrder(writers) {
  const all = [];
  const kept = [];
  helperSteps += writers.length;
  if (!unreadWriters.join || unreadWriters.substituted) unreadWriters.join = joinsAcrossWriters(writers) || unreadWriters.join;
  for (const { cmdWords, feeds, bodies, segTokens = [], piped = false, after } of writers) {
    if (piped || stdoutGoes(segTokens) === 'away') continue;
    const input = { known: true };
    const text = writerBytes(cmdWords, feeds, segTokens, bodies, input);
    if (!text) continue;
    all.push(text);
    if (input.known && !goesToStderr(segTokens, after)) kept.push(text);
  }
  const texts = [];
  for (const parts of kept.length < all.length ? [all, kept] : [all]) {
    if (parts.length < 2) continue;
    chargeReader(parts.reduce((n, part) => n + part.length, 0));
    texts.push(parts.join(''));
  }
  return texts;
}

// #7977: set for the command that is judged when two writers of one list hold texts that join to a protected name, in
// their written order. Each writer gives what it is read to write, or each literal text where that is not known
// (literalTexts). A text that ends its line joins nothing after it, and a writer between two others that certainly
// writes to the reader keeps them apart (plainList). A piece after `=` or `}` counts too, so a variable that is built from
// pieces is found. judgeBashCommand refuses such a command when it has a command reader and no other refusal.
const unreadWriters = { join: false, substituted: false, shape: null, fed: [] };
const WRITER_BASES = new Set(['echo', 'printf', 'cat', 'tee']);
const JOIN_HEAD_RE = /(?:^|[=}]|\$\w+["'])["']?([^\s"'=:;,|&<>()`$!{}@\\]+)/g;
const JOIN_TAIL_RE = /=["']?([^\s"'=:;,|&<>()`$!{}@\\]+)/g;

// Whether a `<&N` of the segment (N not 0) may take another input than the one read for it: N has no redirect, more
// than one, or is a copy itself.
function copiesUnsure(segTokens, bodies) {
  const copied = [];
  const uses = new Map();
  const use = (fd, n) => uses.set(fd, (uses.get(fd) ?? 0) + n);
  for (const t of segTokens) {
    if (t.kind !== 'op') continue;
    const copy = /<&([1-9]\d*)/.exec(t.text);
    if (copy) copied.push(copy[1]);
    const fd = /^([1-9]\d*)[<>]/.exec(t.text);
    if (fd) use(fd[1], t.text.includes('&') ? 2 : 1);
  }
  for (const body of bodies) if (body.fd) use(body.fd, 1);
  return copied.some((fd) => uses.get(fd) !== 1);
}

// What a writer gives: the text it is read to write where that is known (writerBytes), and else each literal text that
// it is given. `ends`: the text ends its line, so nothing joins after it. In a substitution that a shell runs, a
// here-string or here-document does not end a line: the pieces join there.
function literalTexts({ cmdWords, feeds, segTokens = [], bodies = [] }) {
  const [cmd] = commandReadings(cmdWords);
  if (cmd === undefined || !WRITER_BASES.has(cmd.base)) return { texts: [], ends: false, known: false };
  const printer = cmd.base === 'echo' || cmd.base === 'printf';
  const input = { known: true };
  const bytes = writerBytes(cmdWords, feeds, segTokens, bodies, input);
  if (printer && bytes !== null) return { texts: [bytes], ends: bytes.endsWith('\n'), known: true };
  if (printer) {
    const words = cmd.operands.map((w) => w.text);
    const format = (words[0] === '--' ? words[1] : words[0]) ?? '';
    return { texts: words, ends: cmd.base === 'printf' && /(?:\n|(?<!\\)(?:\\\\)*\\n)$/.test(format), known: false };
  }
  if (input.known && !copiesUnsure(segTokens, bodies)) {
    const fed = unreadWriters.substituted && (bodies.length > 0 || hereStringTargets(segTokens).length > 0);
    return { texts: bytes === null ? [] : [bytes], ends: bytes !== null && bytes.endsWith('\n') && !fed, known: true, fed };
  }
  return { texts: [...hereStringTargets(segTokens), ...feeds.hereStrings, ...gatherTexts([feeds.heredocs])], ends: false, known: false };
}

// Words after which a writer of a list may not run, or may write to another place.
const UNPLAIN_WORDS = new Set(['if', 'then', 'elif', 'else', 'for', 'while', 'until', 'case', 'select', 'function', 'do',
  '!', 'exec', 'trap', 'alias', 'exit', 'return', 'break', 'continue']);
// `>&1`, `>/dev/stdout` and `>/dev/fd/1` leave the output where it is.
const staysOnStdout = (segTokens) => segTokens.every((t, k) => t.kind !== 'op' || t.read || !STDOUT_REDIRECT_RE.test(t.text)
  || /^1?>&1$/.test(t.text) || /^\/dev\/(?:stdout|fd\/1)$/.test(segTokens[k + 1]?.text ?? ''));
const PLAIN_SEPARATORS = new Set([undefined, ';', '\n']);
// Whether each writer of the list runs in turn and writes to the reader: writers apart by `;` or a newline, in at most
// the one group around the list, with no stdout redirect.
function plainList(writers) {
  return writers.every(({ segTokens = [], before, piped }, k) => {
    helperSteps += segTokens.length;
    // The opener of the one group is before the first writer.
    if (piped || !(PLAIN_SEPARATORS.has(before) || (k === 0 && (before === '(' || before === '{')))) return false;
    if (segTokens.some((t) => t.kind === 'word' && UNPLAIN_WORDS.has(t.text))) return false;
    return stdoutGoes(segTokens) === null || staysOnStdout(segTokens);
  });
}

// A variable by its name. No value is read and no use is looked for: one that stands anywhere after a `=` counts.
const VARIABLE_RE = /\$(?:\{[!#]?)?[A-Za-z_]/;
// Whether the text appends to a variable, or may give one a value with a variable.
const appends = (text) => text.includes('+=') || (text.includes('=') && VARIABLE_RE.test(text.slice(text.indexOf('='))));
// A quoted string, also one that does not close, or an escaped character. One pass reads them.
const QUOTED_OR_ESCAPED_RE = /'[^']*(?:'|$)|"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)|\\[^]/g;
const STAGE_END_RE = /(\|\||&&|;|\n|(?<!>)\|&?)/;
// The names of the shells, each also with a version after it.
const SHELL_NAME = String.raw`(?:bash|sh|zsh|dash|ksh|mksh|fish)\d*(?:\.\d+)*`;
// A stage of a pipe that is a known shell, and one that is empty or only a comment.
const SHELL_STAGE_RE = new RegExp(String.raw`^[ \t]*(?:(?:${SHELL_NAME}|source)(?![\w.-])|\.[ \t])`);
const EMPTY_STAGE_RE = /^[ \t]*(?:#|$)/;
// A group or a loop as a stage, whose end this pass does not find.
const GROUP_STAGE_RE = /^[ \t]*(?:[{(]|(?:while|until|for|if)(?![\w.-]))/;
// The command gives echo or printf another meaning, so no writer certainly prints.
const REDEFINED_RE = /(?:^|[;&|\n({])[ \t]*(?:alias[ \t]+(?:echo|printf)=|function[ \t]+(?:echo|printf)(?![\w.-])|(?:echo|printf)[ \t]*\([ \t]*\))/;

// Whether a pipe has a stage that is no known shell with a further stage after it, or in a substitution. The first
// known shell ends the search in its pipe.
function filterBeforeReader(text) {
  let [piped, other, shell, empty] = [false, false, false, true];
  for (const [k, part] of text.split(STAGE_END_RE).entries()) {
    if (k % 2 === 1) {
      if (part[0] === '|' && part !== '||') piped = true;
      else if (!(part === '\n' && piped && empty)) [piped, other, shell] = [false, false, false];
      continue;
    }
    empty = EMPTY_STAGE_RE.test(part);
    if (!piped || empty || shell) continue;
    if (other) return true;
    shell = SHELL_STAGE_RE.test(part);
    if (shell) continue;
    if (GROUP_STAGE_RE.test(part) || part.includes(')')) return true;
    other = true;
  }
  return false;
}

// What the whole command says about the lists in it. The pipes are read as written, for a script in quotes, and again
// without the quoted strings, for a filter whose argument holds a separator.
function listShape(command) {
  const joined = command.replace(/\\\n/g, '');
  return {
    filtered: filterBeforeReader(joined) || filterBeforeReader(joined.replace(QUOTED_OR_ESCAPED_RE, "''")),
    redefined: REDEFINED_RE.test(joined),
  };
}

// Of a long text only the two ends are read, where it joins the text before or after it.
const JOIN_END = 256;
const ends = (text) => (text.length > 2 * JOIN_END ? `${text.slice(0, JOIN_END)} ${text.slice(-JOIN_END)}` : text);

// Whether `head` holds `?` or `*`, and the two pieces are a pattern of `.env` or `.secrets`.
function globNames(tail, head) {
  if (head.length > JOIN_END || !/[?*]/.test(head)) return false;
  const pattern = (tail + head).slice((tail + head).lastIndexOf('/') + 1).toLowerCase();
  const source = pattern.replace(/\*+/g, '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('?', '.').replaceAll('*', '.*');
  return pattern.startsWith('.') && ['.env', '.secrets'].some((name) => new RegExp(`^${source}$`).test(name));
}

// Each text and each pair of texts is charged to the reader budget of the command.
function joinsAcrossWriters(writers) {
  const earlier = new Set();
  unreadWriters.shape ??= listShape(exemption.bashLine ?? '');
  const { filtered, redefined } = unreadWriters.shape;
  const plain = !redefined && plainList(writers);
  const given = writers.map(literalTexts);
  // A line end stops a join only where the list goes to its reader with no filter and no text is appended.
  const stops = !filtered && !redefined && !appends(given.flatMap(({ texts }) => texts).join('\n'));
  for (const [k, { texts, ends: endsText, known, fed }] of given.entries()) {
    // In a substitution, the texts of a here-string or here-document are also judged on their own.
    if (fed && stdoutGoes(writers[k].segTokens ?? []) !== 'away') for (const text of texts) unreadWriters.fed.push(text);
    const heads = [];
    const tails = [];
    let endsLine = endsText && stops;
    let single = texts.length === 1;
    for (const whole of texts) {
      let literal = ends(whole);
      chargeReader(literal.length);
      // A `\` before the line end continues the line.
      if (/\\\n?$/.test(literal)) {
        endsLine = false;
        literal = literal.replace(/\\\n?$/, '');
      }
      // Blank space before a text that is known as written keeps it apart from the text before it.
      const spaced = literal.replace(/\\[nrt]/g, ' ');
      const text = known ? spaced.trimEnd() : spaced.trim();
      const pieces = text.split(MENTION_SPLIT_RE).filter((piece) => piece !== '');
      if (pieces.length !== 1) single = false;
      if (pieces.length > 0) tails.push(pieces[pieces.length - 1]);
      for (const m of text.matchAll(JOIN_HEAD_RE)) heads.push(m[1]);
      for (const m of text.matchAll(JOIN_TAIL_RE)) tails.push(m[1]);
    }
    for (const head of heads) {
      for (const tail of earlier) {
        chargeReader(tail.length + head.length);
        if ((namesSecretOperand(tail + head) && !namesSecretOperand(head)) || globNames(tail, head)) return true;
      }
    }
    // A writer that gives one piece and no line end makes a longer tail of each tail before it.
    if (!endsLine && single && tails.length > 0 && tails[0].length <= JOIN_END) {
      for (const tail of [...earlier]) {
        chargeReader(tail.length + tails[0].length);
        if (tail.length <= JOIN_END) tails.push(tail + tails[0]);
      }
    }
    if (plain && known && /\S/.test(texts[0] ?? '')) earlier.clear();
    if (endsLine) continue;
    // Only the last path piece of a tail can begin the name, so few different tails are kept, however long the list is.
    for (const tail of tails) {
      const begin = tail.slice(tail.lastIndexOf('/') + 1).toLowerCase();
      if (startsSecretName(begin) && !namesSecretOperand(begin)) earlier.add(begin);
    }
  }
  return false;
}

// Whether the last redirect of the segment's stdout names standard error. `>& 2` is split at its `&`: the segment ends
// with `>` and `after` is the first token of the next one. writtenInOrder reads the text with such a writer too, so a
// wrong answer here (`2>&1 >&2`, a group with `2>&1`) can only add a script.
function goesToStderr(segTokens, after) {
  let last = -1;
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    if (t.kind === 'op' && !t.read && STDOUT_REDIRECT_RE.test(t.text)) last = k;
  }
  if (last < 0) return false;
  const { text } = segTokens[last];
  if (/^1?>&2-?$/.test(text)) return true;
  const target = segTokens[last + 1];
  if (target === undefined) return /^1?>$/.test(text) && after?.text === '2';
  return target.text === '/dev/stderr' || target.text === '/dev/fd/2';
}

// What an `echo`, `printf`, `cat` or `tee` is read to write, or null. `echo` and a here-string end with a line break,
// `printf` only where its format has one, and `\c` ends the output of `echo -e` with none.
function writerBytes(cmdWords, feeds, segTokens, bodies, input) {
  const [cmd] = commandReadings(cmdWords);
  if (cmd === undefined) return null;
  if (cmd.base === 'cat' || cmd.base === 'tee') {
    if (cmd.base === 'cat' && catReadsFilesOnly(cmd.operands)) return null;
    return stdinText(segTokens, bodies, feeds, input);
  }
  if (cmd.base !== 'echo' && cmd.base !== 'printf') return null;
  const texts = writtenBy(cmd);
  if (texts === null) return null;
  if (cmd.base === 'echo') {
    let start = 0;
    let escapes = false;
    for (; start < cmd.operands.length && /^-[neE]+$/.test(cmd.operands[start].text); start++) {
      const flags = cmd.operands[start].text;
      if (flags.includes('e') || flags.includes('E')) escapes = flags.lastIndexOf('e') > flags.lastIndexOf('E');
    }
    if (escapes) {
      const ended = printfEscapes(cmd.operands.slice(start).map((w) => w.text).join(' '), 'echo');
      if (ended.stop) return ended.text.replaceAll('\0', ' ');
    }
  }
  const text = texts[0].replaceAll('\0', ' ');
  return cmd.base === 'echo' && !hasEchoNoNewline(cmd.operands) ? `${text}\n` : text;
}

// The text a `cat` or `tee` reads on its stdin, or null where it reads a file or nothing. Of the redirects of file
// descriptor 0 the last one counts: a here-string, a here-document (`bodies`, its tokens), a file or a copy of another
// descriptor. `<&0` and a file that is stdin keep the input found before. With none of its own, or one that is not
// known (`input.known` is then false), the command is read as given `feeds` (anyFeed).
const STDIN_REDIRECT_RE = /^0?(?:<<<|<>|<|<&[\d-]*)$/;
const KEEPS_STDIN_RE = /^\/dev\/(?:stdin|fd\/0)$/;
function stdinText(segTokens, bodies = [], feeds, input) {
  let last = -1;
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    if (t.kind !== 'op' || t.namedFd || !STDIN_REDIRECT_RE.test(t.text)) continue;
    if (/^0?<&0-?$/.test(t.text) || (/^0?<>?$/.test(t.text) && KEEPS_STDIN_RE.test(segTokens[k + 1]?.text))) continue;
    last = k;
  }
  let body = null;
  for (const h of bodies) if (!h.fd || h.fd === '0') body = h; // one kind of heredoc token has no `fd`
  helperSteps += segTokens.length + bodies.length;
  if (body !== null && (last < 0 || BEFORE_HEREDOC.has(segTokens[last]))) return deliveredBody(body);
  if (last < 0) return anyFeed(feeds);
  const { text } = segTokens[last];
  const target = segTokens[last + 1];
  if (text.endsWith('<<<')) return target?.kind === 'word' ? `${target.text}\n` : null;
  const copy = /^0?<&(\d+)-?$/.exec(text);
  if (copy) return descriptorText(copy[1], segTokens, last, bodies, feeds, input);
  if (text.includes('<&')) return null; // `<&-` closes stdin
  // `<& 3` and `<&$n` are split at the `&`, and an expansion may name stdin: not known.
  if (target?.kind !== 'word' || expands(target)) return unknownInput(feeds, input);
  const named = /^\/dev\/fd\/(\d+)$/.exec(target.text);
  return named ? descriptorText(named[1], segTokens, last, bodies, feeds, input) : null;
}

function unknownInput(feeds, input) {
  input.known = false;
  return anyFeed(feeds);
}

// What descriptor `n` holds at token `at`, where a redirect of the same command gave it; else unknownInput.
function descriptorText(n, segTokens, at, bodies, feeds, input) {
  const redirect = new RegExp(`^${n}[<>]`);
  for (let k = at - 1; k >= 0; k--) {
    const t = segTokens[k];
    if (t.kind !== 'op' || !redirect.test(t.text)) continue;
    const target = segTokens[k + 1];
    if (target?.kind !== 'word' || expands(target)) break;
    if (t.text === `${n}<<<`) {
      // A here-document of the same descriptor after it is the last one.
      if (segTokens.slice(k + 1, at).some((u) => HEREDOC_AFTER.get(u)?.has(n))) break;
      return `${target.text}\n`;
    }
    if ((t.text === `${n}<` || t.text === `${n}<>`) && !target.text.startsWith('/dev/')) return null; // a file
    break;
  }
  const body = bodies.findLast((h) => h.fd === n);
  return body === undefined ? unknownInput(feeds, input) : deliveredBody(body);
}

// The last here-string, or else the last here-document, that the command or a group around it is given, or null.
function anyFeed({ hereStrings, heredocs }) {
  if (hereStrings.length > 0) return `${hereStrings[hereStrings.length - 1]}\n`;
  return heredocs.length > 0 ? heredocs[heredocs.length - 1] : null;
}

// The body of heredoc token `h` as the command reads it (heredocTexts has it last); `<<-` removes the leading tabs.
function deliveredBody(h) {
  const read = heredocTexts(h);
  const text = read[read.length - 1];
  if (!h.stripTabs) return text;
  chargeReader(text.length);
  return text.replace(/^\t+/gm, '');
}

// Whether what segment `seg` writes goes into the next command and not on to the reader of the whole list: a pipe
// follows it, and the command after the pipe is not one that passes its stdin on.
function pipedOn(seg, sepAfter, nextTokens = [], nextBodies = []) {
  const sep = sepAfter.get(seg);
  if (sep !== '|' && sep !== '|&') return false;
  return nextBodies.length > 0 || hereStringTargets(nextTokens).length > 0 || !passesStdinOn(commandWords(nextTokens));
}

// Adds what a `cat` or `tee` prints for one segment or stage, whose first reading gave `first`. A text not written
// before goes to `scripts`, one time. A text that another segment or stage wrote already is one more run of it
// (`NAME+=`): it goes to `again`, which the caller adds after all the other scripts, so no script before it changes.
// The scripts of writtenInOrder hold the repeats too; `again` helps where such a script lacks a writer or holds one
// that does not run.
function addPrinted(texts, first, { written, scripts, again }) {
  const own = new Set(first);
  for (const text of texts) {
    if (!written.has(text)) {
      written.add(text);
      scripts.push(text);
    } else if (!own.has(text)) {
      again.push(text);
    }
  }
}

// The word tokens of the stages piped into segment `s`, as pipeStages finds them through filter stages (#5492);
// each one's stage (its feeds, whether it is filtered) is kept in STAGE_OF.
const STAGE_OF = new WeakMap();
function pipeSources(s, bySeg, sepAfter, ctx) {
  return pipeStages(s, bySeg, sepAfter, ctx, true).map((stage) => {
    STAGE_OF.set(stage.words, stage);
    return stage.words;
  });
}

// The stages piped into segment `s`, nearest first: the one right before it, as before, and past each stage that
// passes its stdin on (passesStdinOn), the one before that (#5492, #6182), every hop a pipe. [] without a pipe. Each
// is its word tokens (`words`), those without its redirect targets (`cmdWords`), and its heredoc bodies and here-strings
// (`feeds`). A source handed out before in this scan is charged its words and four times its bytes before it is read
// again: every command reading the pipe walks back to it (`… | tee xargs env | tee xargs env …` reaches the producer
// from each stage), so the reads would otherwise grow as stages times bytes.
// With `throughFilters` (a shell's stdin, #5492), the walk also goes on past a stage that neither passes its stdin
// on nor writes text of its own (`head`, `sort`, `grep` …): that stage and every one before it is `filtered`, read
// fail closed by mentionInStage since what reaches the shell is not computed.
function pipeStages(s, bySeg, sepAfter, ctx, throughFilters = false) {
  const stages = [];
  const bodies = heredocBodiesBySegMap.get(bySeg);
  let filtered = false;
  // `inner`: a stage inside a group or compound command, read past its leading reserved words (pastReserved).
  const stageAt = (segIdx, inner = false) => {
    const seg = bySeg.get(segIdx) || [];
    const all = seg.filter((t) => t.kind === 'word');
    const words = inner ? pastReserved(all) : all;
    const heredocs = heredocListTexts((bodies && bodies.get(segIdx)) || []);
    if (ctx.pipeSourcesRead.has(seg)) {
      let bytes = 0;
      for (const w of words) bytes += w.text.length;
      for (const h of heredocs) bytes += h.length;
      charge(ctx, TOKEN_WORK * (words.length + bytes) + 1);
    } else {
      ctx.pipeSourcesRead.add(seg);
    }
    const cmdWords = inner ? pastReserved(commandWords(seg)) : commandWords(seg);
    const moved = fdMoved(seg, (bodies && bodies.get(segIdx)) || []);
    const piped = pipedOn(segIdx, sepAfter, bySeg.get(segIdx + 1), bodies && bodies.get(segIdx + 1));
    const feeds = { heredocs, hereStrings: hereStringTargets(seg), moved };
    const after = sepAfter.get(segIdx) === '&' ? bySeg.get(segIdx + 1)?.[0] : undefined;
    const before = sepAfter.get(segIdx - 1);
    const stage = { words, cmdWords, segTokens: seg, after, before, bodies: bodies && bodies.get(segIdx), piped, feeds, filtered };
    stages.push(stage);
    return stage;
  };
  for (let at = s; ;) {
    const { op, prevSeg } = precedingOp(at, bySeg, sepAfter);
    if ((op !== '|' && op !== '|&') || prevSeg < 0) {
      // A pipe inside a group (`… | (true; cat | bash)`) also reads what is piped into the group: the walk goes on
      // from its opener, every stage before it filtered, since which command inside reads that is not sorted.
      const opener = throughFilters ? groupOpener(at, bySeg, sepAfter, ctx) : -1;
      if (opener === -1) return stages;
      if (opener === UNKNOWN_OPENER) {
        for (let g = at - 1; g >= 0; g--) {
          if (!(bySeg.get(g) || []).some((t) => t.kind === 'word')) continue;
          stageAt(g, true).filtered = true;
          charge(ctx, TOKEN_WORK + 1);
        }
        return stages;
      }
      filtered = true;
      charge(ctx, GIT_COMMAND_WORK);
      at = opener + 1;
      continue;
    }
    // A redirect after a group's closer (`(cat) 2>/dev/null | sh`, a `{name}` fd word too) is a filtered stage, as
    // before, and the group is the one behind it.
    let last = prevSeg;
    let redirectOnly = false;
    if (GROUP_CLOSERS.has(sepAfter.get(prevSeg - 1))) {
      const prev = [...(bySeg.get(prevSeg) || []), ...((bodies && bodies.get(prevSeg)) || [])];
      charge(ctx, prev.length);
      const named = new Set(prev.map((t) => t.namedFd || (t.kind === 'heredoc' && t.fd)).filter(Boolean));
      redirectOnly = commandWords(bySeg.get(prevSeg) || []).every((w) => named.has(w.text));
    }
    if (redirectOnly) {
      const stage = stageAt(prevSeg);
      stage.filtered = true;
      charge(ctx, TOKEN_WORK * stage.words.length + 1 + GIT_COMMAND_WORK);
      last = prevSeg - 1;
    }
    // A group (`( … )`, `{ …; }`) writes what each command inside it writes: every one is a stage, read fail closed
    // by a shell (#5492). A closer nothing opens (a `case` pattern's `)`) reads every segment back to the start.
    const group = pipedGroup(last, at, bySeg, sepAfter, ctx);
    if (group) {
      const inner = [];
      for (let g = group.close; g > group.start; g--) {
        if (!(bySeg.get(g) || []).some((t) => t.kind === 'word')) continue;
        const stage = stageAt(g, true);
        stage.filtered = throughFilters;
        inner.push(stage);
        charge(ctx, TOKEN_WORK + 1);
      }
      // A heredoc or here-string given to the group is the stdin of each command inside it, and not the pipe, unless
      // an fd is duplicated or redirected beside it (`(cat <&3) 3<&0 <<< x`): the walk then goes on, failing closed.
      const fed = groupFeeds(group.close, at, bySeg, bodies, ctx);
      const isFed = fed.heredocs.length > 0 || fed.hereStrings.length > 0;
      for (const stage of isFed ? inner : []) {
        stage.feeds = { heredocs: joinedFeeds(stage.feeds.heredocs, fed.heredocs),
          hereStrings: joinedFeeds(stage.feeds.hereStrings, fed.hereStrings), moved: stage.feeds.moved || fed.fdMoved };
      }
      if (group.start === -1 || !throughFilters || (isFed && !fed.fdMoved)) return stages;
      if (fed.fdMoved) {
        filtered = true;
        charge(ctx, GIT_COMMAND_WORK);
        at = group.start;
        continue;
      }
      // The group reads the pipe through each command inside it that reads its stdin, and the walk goes on past it
      // as past a plain stage; when every one writes its own text (`| (echo hi) |`), nothing reads the pipe.
      const passes = inner.some(({ words, cmdWords }) => passesStdinOn(words) || passesStdinOn(cmdWords));
      const filters = inner.some((stage) => !passesStdinOn(stage.words) && !passesStdinOn(stage.cmdWords) && !writesOwnText(stage));
      if (!passes && !filters) return stages;
      if (filters) filtered = true;
      // Each hop past a filtering group is priced as one past a filter stage (below).
      charge(ctx, filtered ? GIT_COMMAND_WORK : 0);
      at = group.start;
      continue;
    }
    // A compound command (`for … done`, `if … fi`, `case … esac`) writes what each command inside it writes: every
    // one back to its opener is a stage, read fail closed, and the walk goes on past it, every stage before it
    // filtered; with no opener to match (compoundStart), every segment before it is a stage. A heredoc or
    // here-string given to it is given to each command inside, and the walk still goes on: the opener matched may
    // be reached by a pipe of its own (`… | for | done <<< x`).
    if (throughFilters && COMPOUND_CLOSERS.has(commandHead(bySeg.get(prevSeg) || [])[0])) {
      const opener = compoundStart(prevSeg, bySeg, sepAfter, ctx);
      stageAt(prevSeg).filtered = true;
      charge(ctx, TOKEN_WORK + 1);
      const inner = [];
      for (let g = prevSeg - 1; g >= Math.max(opener, 0); g--) {
        if (!(bySeg.get(g) || []).some((t) => t.kind === 'word')) continue;
        const stage = stageAt(g, true);
        stage.filtered = true;
        inner.push(stage);
        charge(ctx, TOKEN_WORK + 1);
      }
      const fed = groupFeeds(prevSeg - 1, prevSeg + 1, bySeg, bodies, ctx);
      const isFed = fed.heredocs.length > 0 || fed.hereStrings.length > 0;
      for (const stage of isFed ? inner : []) {
        stage.feeds = { heredocs: joinedFeeds(stage.feeds.heredocs, fed.heredocs),
          hereStrings: joinedFeeds(stage.feeds.hereStrings, fed.hereStrings), moved: stage.feeds.moved || fed.fdMoved };
      }
      if (opener === -1) return stages;
      filtered = true;
      charge(ctx, GIT_COMMAND_WORK);
      at = opener;
      continue;
    }
    const stage = stageAt(prevSeg);
    const { words, cmdWords } = stage;
    if (!passesStdinOn(words) && !passesStdinOn(cmdWords)) {
      if (!throughFilters || writesOwnText(stage)) return stages;
      filtered = true;
      stage.filtered = true;
    }
    // A hop past a filter reads every reading of the stage several times over, and each shell of a chain of them
    // walks back to the start (`x | sh | x | sh …`), so it is priced as a git command is.
    charge(ctx, TOKEN_WORK * words.length + 1 + (filtered ? GIT_COMMAND_WORK : 0));
    at = prevSeg;
  }
}

// When the pipe into segment `at` comes from a group closing after segment `last` (a `)` or `}` among the
// separators between them), the segment whose separator closes it (`close`) and the one whose separator opens it
// (`start`, -1 when none does or a closer meets an opener of the other kind); null when no group closes there. A
// `{` after a command's words (`echo {`) is an argument, not an opener (opensGroup). Each separator passed is charged.
const GROUP_CLOSERS = new Set([')', '}']);
function pipedGroup(last, at, bySeg, sepAfter, ctx) {
  let close = -1;
  for (let q = last; q < at; q++) {
    charge(ctx, 1);
    if (GROUP_CLOSERS.has(sepAfter.get(q))) close = q;
  }
  if (close === -1) return null;
  const closers = [];
  for (let r = close; r >= 0; r--) {
    charge(ctx, 1);
    const text = sepAfter.get(r);
    if (GROUP_CLOSERS.has(text)) {
      closers.push(text);
    } else if (opensGroup(text, bySeg.get(r))) {
      if (closers.pop() !== (text === '(' ? ')' : '}')) return { close, start: -1 };
      if (!closers.length) return { close, start: r };
    }
  }
  return { close, start: -1 };
}

// Whether separator `text` ending a segment of `segTokens` opens a group: a `(`, or a `{` that no word but a
// reserved one (`do {`, `then {`) comes before.
function opensGroup(text, segTokens) {
  if (text === '(') return true;
  return text === '{' && (segTokens || []).every((t) => t.kind !== 'word' || (plainWord(t) && LEADING_RESERVED.has(t.text)));
}

// The heredoc bodies and here-strings given to a group closing after segment `close`, before the pipe into segment
// `at` (`(cat) <<< 'x' | sh`), charged their tokens and bytes; `fdMoved` when an fd is duplicated or another input
// redirected there, or one is given on another fd than 0 (`3<<< x`), which may keep the pipe readable.
const STDIN_FEED_RE = /^0?<<<$/;
function groupFeeds(close, at, bySeg, bodies, ctx) {
  let moved = false;
  const heredocs = [];
  const hereStrings = [];
  for (let g = close + 1; g < at; g++) {
    const seg = bySeg.get(g) || [];
    if (fdMoved(seg, (bodies && bodies.get(g)) || [])) moved = true;
    for (const h of (bodies && bodies.get(g)) || []) heredocs.push(heredocTexts(h));
    hereStrings.push(hereStringTargets(seg));
    charge(ctx, TOKEN_WORK * seg.length + 1);
  }
  const feeds = { heredocs: gatherTexts(heredocs), hereStrings: gatherTexts(hereStrings), fdMoved: moved };
  let bytes = 0;
  for (const text of feeds.heredocs) bytes += text.length;
  for (const text of feeds.hereStrings) bytes += text.length;
  charge(ctx, TOKEN_WORK * bytes);
  return feeds;
}

// Whether a segment's tokens duplicate an fd or redirect another input, or give a heredoc or here-string on an fd
// other than 0 (`3<<< x`, `{fd}<<EOF`): what is then on stdin may still be the pipe.
function fdMoved(segTokens, heredocs) {
  return segTokens.some((t) => t.kind === 'op' && (t.dup || (t.read && !t.text.endsWith('<<<'))
    || (t.text.endsWith('<<<') && (t.namedFd || !STDIN_FEED_RE.test(t.text)))))
    || heredocs.some((h) => h.fd !== undefined && h.fd !== '' && h.fd !== '0');
}

// The segment whose separator opens the group segment `at` sits in, past one right before `at`, whose stdin is
// that of the group around it; -1 when there is none. Each segment's innermost opener is found once per script
// (GROUP_OPENERS), charged a unit a separator, since every command of a script may walk a pipe. A `)` inside a
// `case` closing no group opened in it is a pattern's; a closer matching no opener, an `esac` with any group still
// open, or a `case` or `esac` that is also a redirect target leaves every opener after it UNKNOWN_OPENER.
const GROUP_OPENERS = new WeakMap();
const UNKNOWN_OPENER = -2;
function groupOpener(at, bySeg, sepAfter, ctx) {
  let openers = GROUP_OPENERS.get(sepAfter);
  if (!openers) {
    openers = [];
    const open = [];
    let cases = 0;
    let unknown = false;
    let last = -1;
    for (const g of sepAfter.keys()) if (g > last) last = g;
    for (let g = 0; g <= last + 1; g++) {
      const top = open.length ? open[open.length - 1] : null;
      openers.push(unknown ? UNKNOWN_OPENER : top ? top.seg : -1);
      // Counted on the command words, past redirect targets (`>case`), and unsure where the words with them differ.
      const segTokens = bySeg.get(g) || [];
      charge(ctx, segTokens.length);
      const step = caseStep(commandHead(commandWords(segTokens)));
      if (step !== caseStep(commandHead(segTokens))) unknown = true;
      if (step < 0 && (!cases || top)) unknown = true;
      cases += step;
      const text = sepAfter.get(g);
      if (opensGroup(text, segTokens)) open.push({ seg: g, text, cases });
      else if (text === ')' && cases > 0 && (!top || top.cases < cases)) continue; // a case pattern
      else if (GROUP_CLOSERS.has(text)) {
        if (!top || top.cases !== cases || top.text !== (text === ')' ? '(' : '{')) unknown = true;
        open.pop();
      }
    }
    charge(ctx, openers.length);
    GROUP_OPENERS.set(sepAfter, openers);
  }
  let opener = openers[at] ?? -1;
  if (opener >= 0 && opener + 1 === at) opener = openers[opener];
  return opener;
}

// Words past the reserved words a command inside a group or compound command may follow (`do echo …`, `then printf
// …`, `while cat`) and a `for`, `select` or `case` opening one, so the stage is read as the command it runs (#5492).
// Only reserved words are dropped, none of which names a file.
const COMPOUND_HEADS = new Set(['for', 'select', 'case']);
function pastReserved(words) {
  let i = 0;
  while (i < words.length && plainWord(words[i]) && (LEADING_RESERVED.has(words[i].text) || COMPOUND_HEADS.has(words[i].text))) i++;
  return i ? words.slice(i) : words;
}

// The segment opening the compound command whose `done`, `fi` or `esac` is segment `close`'s first word: a `for`,
// `while`, `until` or `select`, an `if`, or a `case … in`, matched by nesting over each segment's leading reserved
// words, the nearest first. -1 when none matches, or when the match is not sure: a closing word that does not fit,
// or a reserved word in a segment ending at a `)` other than the `case … in` before its first pattern (a `case`
// pattern such as `while)`). Each segment passed is charged.
const COMPOUND_CLOSERS = new Set(['done', 'fi', 'esac']);
const COMPOUND_OPENERS = new Map([['for', 'done'], ['while', 'done'], ['until', 'done'], ['select', 'done'], ['if', 'fi'], ['case', 'esac']]);
function compoundStart(close, bySeg, sepAfter, ctx) {
  const open = [commandHead(bySeg.get(close) || [])[0]];
  for (let r = close - 1; r >= 0; r--) {
    charge(ctx, TOKEN_WORK + 1);
    const seg = bySeg.get(r) || [];
    charge(ctx, seg.length);
    const { openers, closer } = compoundWords(commandWords(seg));
    const written = compoundWords(seg);
    if (written.closer !== closer || written.openers.join(' ') !== openers.join(' ')) return -1; // `>for`, `2>esac`
    const pattern = sepAfter.get(r) === ')';
    if (closer) {
      if (pattern) return -1;
      open.push(closer);
      continue;
    }
    if (pattern && openers.length && !(openers.length === 1 && openers[0] === 'case')) return -1;
    for (let k = openers.length - 1; k >= 0; k--) {
      if (COMPOUND_OPENERS.get(openers[k]) !== open[open.length - 1]) return -1;
      open.pop();
      if (!open.length) return r;
    }
  }
  return -1;
}

// The compound-command openers among a segment's leading reserved words (`then if while …`), and the closing word
// it starts with; a quoted word is never a reserved one, and `case` opens only before `WORD in`. Read on the command
// words and on every word, which differ where a reserved word is a redirect target (compoundStart).
function compoundWords(segTokens) {
  const words = segTokens.filter((t) => t.kind === 'word').map((t) => (plainWord(t) ? t.text : null));
  const openers = [];
  for (let i = 0; i < words.length; i++) {
    const text = words[i];
    if (text === 'if' || text === 'while' || text === 'until') {
      openers.push(text);
    } else if (text === 'for' || text === 'select' || (text === 'case' && words[i + 2] === 'in')) {
      openers.push(text);
      break;
    } else if (!LEADING_RESERVED.has(text)) {
      return { openers, closer: !openers.length && COMPOUND_CLOSERS.has(text) ? text : null };
    }
  }
  return { openers, closer: null };
}

// +1 for a segment head opening a `case`, -1 for an `esac`, else 0.
function caseStep([first, , third]) {
  return first === 'case' && third === 'in' ? 1 : first === 'esac' ? -1 : 0;
}

// A word bash may read as a reserved word: written with no quote or backslash in it.
function plainWord(t) {
  return t.quoted === 'none' && !t.escaped;
}

// The first three words of a segment past leading reserved words (`do`, `then` …), a quoted one as null, since a
// quoted word is never a reserved one.
function commandHead(segTokens) {
  const out = [];
  for (const t of segTokens) {
    if (t.kind !== 'word') continue;
    if (out.length === 3) break;
    const text = plainWord(t) ? t.text : null;
    if (out.length || !LEADING_RESERVED.has(text)) out.push(text);
  }
  return out;
}

// A stage whose output does not come from its stdin: an echo or a printf, a `cat` or `tee` given a heredoc or
// here-string of its own on fd 0, or a `cat` naming files and not `-` (`cat gen.sh`, whose text is not knowable).
function writesOwnText({ words, cmdWords, feeds }) {
  if (words.some((w) => w.substituted || w.procsub !== undefined)) return false; // `echo "$(cat)"` may print its stdin
  const fed = !feeds.moved && (feeds.heredocs.length > 0 || feeds.hereStrings.length > 0);
  return [words, cmdWords].some((ws) => commandReadings(ws).some((cmd) => cmd.base === 'echo' || cmd.base === 'printf'
    || (fed && (cmd.base === 'cat' || cmd.base === 'tee')) || (cmd.base === 'cat' && catReadsFilesOnly(cmd.operands))));
}

// An fd path (`/dev/stdin`, `/dev/fd/0`, isFdPath) may be the pipe, so it counts as `-` (#5492).
function catReadsFilesOnly(operands) {
  const named = operands.filter((w) => !w.text.startsWith('-') || w.text === '-');
  return named.length > 0 && !named.some((w) => w.text === '-' || isFdPath(w.text));
}

// A filtered stage (pipeStages), failing closed: a secret name its words, what it writes, or its heredocs and
// here-strings mention, a `/` read as a break too (`sed 's/x/cat .env/'`), charged its words and eight times its
// bytes first.
function mentionInStage({ words, feeds }, ctx) {
  const fed = gatherTexts([feeds.heredocs, feeds.hereStrings]);
  let bytes = 0;
  for (const w of words) bytes += w.text.length;
  for (const text of fed) bytes += text.length;
  charge(ctx, 2 * TOKEN_WORK * (words.length + bytes) + 1);
  const hit = mentionInSource(words, ctx);
  if (hit) return hit;
  for (const text of [...words.map((w) => w.text), ...fed]) {
    const named = mentionedSecret(text) || mentionedSecret(text.replaceAll('/', ' '));
    if (named) return secretRead(named);
  }
  return null;
}

// A stage that passes its stdin on, under any reading of it: a `tee`, or a `cat` whose operands are all options or
// `-` (#5492, #6182). A heredoc or here-string given to it is read beside, as what it prints.
function passesStdinOn(words) {
  return commandReadings(words).some((cmd) => cmd.base === 'tee'
    || (cmd.base === 'cat' && cmd.operands.every((w) => w.text.startsWith('-'))));
}

// xargs's options as GNU findutils 4.9 reads them, for finding the command it
// runs: these short options take a value attached or as the next word (BSD's
// -J, -R and -S too), `-e`, `-i` and `-l` take one only attached, and these
// long options take one as `=value` or as the next word (any unambiguous
// prefix). A short-option word is read flag by flag: the first flag that takes
// a value takes the rest of the word, or the next word when it ends the word
// (`-tn 1`, `-0I {}`).
const XARGS_ONE_RE = /^\s*\+?0*1$/; // a count of 1, as xargs's strtol reads it (`-n01`)
const XARGS_LONG_VALUE = ['--arg-file', '--delimiter', '--max-args', '--max-chars', '--max-procs', '--process-slot-var'];

// Index of the command xargs runs among operands[from..to), or -1, read by the same option reader as the
// main xargs scan.
function xargsCommandIndex(operands, from, to) {
  const { subIdx } = xargsSubCommand(operands.slice(from, to));
  return subIdx === -1 ? -1 : subIdx + from;
}

// The string xargs replaces with each input among its options in
// operands[from..to): `-I R`, `-IR`, BSD `-J R`, `-i` / `-iR` and
// `--replace[=R]` (any unambiguous prefix; `{}` when no R), unless a later
// `-L`, `-l`, `--max-lines`, or `-n` / `--max-args` with a count other than
// 1, cancels it. null when xargs appends the input
// after the command's words. With `cancels` false, nothing cancels it
// (xargsReplaceStrs).
function xargsReplaceString(operands, from, to, cancels = true) {
  let rep = null;
  for (let m = from; m < to; m++) {
    const t = operands[m].text;
    if (t === '--' || t.length < 2 || t[0] !== '-') break;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      if (name.length >= 3 && '--replace'.startsWith(name)) {
        rep = eq === -1 ? '{}' : t.slice(eq + 1);
      } else if (name.length >= 7 && '--max-lines'.startsWith(name)) {
        if (cancels) rep = null;
      } else if (name.length >= 7 && '--max-args'.startsWith(name)) {
        const v = eq !== -1 ? t.slice(eq + 1) : m + 1 < to ? operands[m + 1].text : '';
        if (!XARGS_ONE_RE.test(v) && cancels) rep = null;
        if (eq === -1) m++;
      } else if (eq === -1 && XARGS_LONG_VALUE.some((l) => l.startsWith(t))) {
        m++;
      }
      continue;
    }
    for (let c = 1; c < t.length; c++) {
      if (t[c] === 'i') {
        rep = t.slice(c + 1) || '{}';
        break;
      }
      if (t[c] === 'I' || t[c] === 'J') {
        if (c < t.length - 1) rep = t.slice(c + 1);
        else if (m + 1 < to) rep = operands[++m].text;
        break;
      }
      // GNU lets the last of -I/-i/--replace and -L/-l/--max-lines/-n win: a
      // later -L, or -n with any count but 1, puts xargs back to appending
      // its input.
      if ((t[c] === 'L' || t[c] === 'l') && cancels) rep = null;
      if (t[c] === 'n') {
        const v = c < t.length - 1 ? t.slice(c + 1) : m + 1 < to ? operands[m + 1].text : '';
        if (!XARGS_ONE_RE.test(v) && cancels) rep = null;
      }
      if (XARGS_SHORT_OPTIONAL.includes(t[c])) break;
      if (XARGS_SHORT_VALUE.includes(t[c])) {
        if (c === t.length - 1) m++;
        break;
      }
    }
  }
  return rep === '' ? null : rep;
}

// `find … | xargs cat`: the upstream segment's operands become file names the
// sub-command reads. Only inferred across a real pipe and when stdin is not
// redirected by `-a`/`--arg-file`. A sub-command that is itself a shell
// (`xargs -I{} sh -c 'cat .env'`) carries a literal script and is scanned in
// mode c whether or not a pipe feeds it. The sub-command's prefix variables
// (`xargs env GIT_CONFIG_…=… sh -c …`) are in scope for all of it (#5492).
function scanXargsPipe(operands, s, bySeg, sepAfter, depth, reading, ctx, heredocs = [], hereStrings = []) {
  const options = xargsSubCommand(operands);
  if (options.subIdx === -1) return null; // no sub-command: xargs defaults to echo

  // The sub-command is resolved through the same wrappers a top-level command is (`xargs sudo sh -c '…'`,
  // `xargs timeout 5 sh -c '…'`, `xargs env sh -c '…'`, #6114); nothing but wrappers left reads as the bare word.
  // Each reading of it is read (commandReadings), the earlier first.
  for (const resolvedSub of commandReadings(operands.slice(options.subIdx), true)) {
    const hit = scanXargsSub(resolvedSub, operands, options, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings);
    if (hit) return hit;
  }
  return null;
}

// scanXargsPipe for one reading of the sub-command, `resolvedSub` (null when only wrappers are left).
function scanXargsSub(resolvedSub, operands, { subIdx, argFile, replaceStr, delimiter }, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings) {
  const saved = ctx.shellVars;
  ctx.shellVars = shellVarFrame(saved, resolvedSub ? resolvedSub.assigns : []);
  try {
    const writtenBase = programName(operands[subIdx].text);
    const subBase = resolvedSub ? resolvedSub.base : writtenBase;
    const subOperands = resolvedSub ? resolvedSub.operands : operands.slice(subIdx + 1);
    const sourced = startupFileRead(resolvedSub, subBase, true, heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
    if (sourced) return sourced;
    const subIsShell = SHELL_INTERPRETERS.has(subBase);
    // An unknown command whose operands name a shell, git or another launcher (`xargs ionice sh -c`) is read like a
    // shell sub-command (#5492): its stdin under `-a`, and the piped words fail closed below.
    const subLaunches = resolvedSub !== null && readsLauncherOperands(subBase) && subOperands.some((w) => isLauncherWord(w.text));
    if (subIsShell) {
      // Heredocs/here-strings belong to xargs, not the sub-shell, unless `-a` leaves xargs's stdin to it (#5492).
      const toSub = argFile !== null;
      const hit = scanShellInterpreter(subOperands, toSub ? heredocs : [], toSub ? hereStrings : [], s, bySeg, sepAfter, depth, reading, ctx);
      if (hit) return hit;
      // Before the arg-file and pipe checks below: a replace string is filled from `-a list` or `< list` too (#6282).
      const unseen = withUnseenWords(subOperands, replaceStr);
      if (unseen !== subOperands) {
        const unseenHit = scanShellInterpreter(unseen, [], [], s, bySeg, sepAfter, depth, reading, ctx);
        if (unseenHit) return unseenHit;
      }
    } else {
      // Any other sub-command (`git -c …`, `ssh -o …`, `watch 'cat .env'`) is scanned as the command xargs runs, at
      // xargs's depth (#5492, #6282): the words are xargs's, not a new script body, and each rescan holds one xargs
      // fewer, so it ends. The words xargs adds are ones the guard does not see, so a search tool in it keeps no
      // carve-out, and one that ends in wrappers or another xargs has a command, theirs (`xargs xargs -a list`).
      // Scanned once, plainly: the words are quoted, so the readings would only repeat it.
      const stdin = argFile !== null && subLaunches ? gatherTexts([...heredocs.map(heredocTexts), hereStrings]).map((text) => `<<< ${shellQuote(text)}`) : [];
      const added = resolvedSub === null || subBase === 'xargs' ? ['"$@"'] : [];
      const text = [...operands.slice(subIdx).map((w) => shellQuote(w.text)), ...added, ...stdin].join(' ');
      charge(ctx, text.length);
      const inherited = noSearchCarveOut;
      noSearchCarveOut = true;
      try {
        const hit = scanCommand(text, depth, false, ctx, true);
        if (hit) return hit;
      } finally {
        noSearchCarveOut = inherited;
      }
    }
    // Asked after each check below has found nothing, so their block, with its code and path, stands.
    const filled = () => (argFile === null || STDIN_PATHS.has(xargsUnquoted(argFile))
      ? xargsFilledRead(subBase, subOperands, replaceStr, delimiter, s, bySeg, sepAfter, ctx) : null);
    // The exemption stays keyed on the word as written: a wrapper in front (`xargs sudo ls`) does not make a
    // command that reads nothing exempt where it was not before, so nothing denied earlier is allowed now.
    if (NON_READING_COMMANDS.has(writtenBase) && !addedWordsAreRead(subBase, subOperands, [replaceStr])) return filled();

    const sub = { resolvedSub, subBase, subOperands, subIsShell, subLaunches };
    // #6282's stdin model first, then #5492's walk of the stages piped in (only without `-a`, whose words are not
    // the pipe's), then the stdin model's checks that must come after every other.
    let lastChecks = null;
    return xargsStdinRead(operands, { subIdx, argFile, replaceStr, delimiter }, sub, s, bySeg, sepAfter, depth, ctx, (checks) => { lastChecks = checks; })
      || (argFile === null ? xargsStagesRead(operands, subIdx, replaceStr, sub, s, bySeg, sepAfter, depth, ctx, heredocs, hereStrings) : null)
      || (lastChecks !== null ? lastChecks() : null)
      || filled();
  } finally {
    ctx.shellVars = saved;
  }
}

// The words xargs reads on stdin: every one is a candidate file name — the NON_READING exemption is bypassed for it,
// but the `.env.example|…` suffix exemption in isSecretBasename still holds.
function judgeXargsWords(words, { subIsShell, subOperands }, replaceStr, depth, ctx) {
  if (subIsShell) {
    // The shell's script comes from xargs itself: `… | xargs sh -c` runs each piped word (quote-removed) as the
    // script, and `xargs -I{} sh -c 'cat {}'` runs the script with the word substituted for `{}`.
    const hit = scanXargsShellScripts(subOperands, replaceStr, words, depth, ctx);
    if (hit) return hit;
  }
  for (const w of words) {
    if (operandNamesSecret(w.text)) return secretRead(w.text);
    // xargs removes quotes and backslashes from the words it reads on stdin, so `@".env"` reaches the
    // sub-command as `@.env` (#6114): the word is judged the way the sub-command receives it too.
    const received = xargsUnquoted(w.text);
    if (received !== w.text && operandNamesSecret(received)) return secretRead(w.text);
  }
  return null;
}

// #6282: xargs's words from its here-string, heredoc, the command piped in and the stdin model (segmentStdin). The
// checks that must run after every other, #5492's included, are handed to `defer` instead of run.
function xargsStdinRead(operands, { subIdx, argFile, replaceStr, delimiter }, sub, s, bySeg, sepAfter, depth, ctx, defer) {
  const { subIsShell, subOperands } = sub;
  const judgeStdinWords = (words) => judgeXargsWords(words, sub, replaceStr, depth, ctx);

  // With `-a`, stdin is the sub-command's, not xargs's: the arg file is judged below (#6282).
  if (argFile === null) {
    // A here-string feeds xargs its text as stdin (`xargs cat <<< .env`, #6433): each word of it is a candidate.
    const hereTexts = gatherTexts([hereStringTargets(bySeg.get(s) || [])]);
    const hereWords = hereTexts.flatMap((text) => splitOutsideParams(text)).map((text) => ({ text }));
    if (hereWords.length) {
      const hit = judgeStdinWords(hereWords);
      if (hit) return hit;
    }
    // A heredoc is stdin the same way: its body's words are the names xargs reads.
    const bodyWords = gatherTexts(((heredocBodiesBySegMap.get(bySeg) || new Map()).get(s) || []).map(heredocTexts))
      .flatMap((body) => splitOutsideParams(body)).map((text) => ({ text }));
    if (bodyWords.length) {
      const hit = judgeStdinWords(bodyWords);
      if (hit) return hit;
    }
  }

  // The operands of the command piped in are judged as the words xargs reads, as next judges them, before any check
  // below can return (#6408 Major 1 of the fifth review): `printf '%d\n' .env | xargs sh -c 'echo hi'` stays blocked
  // although the guard does not render that printf and the script takes no word. With `-a` the pipe is not xargs's.
  const { op, prevSeg } = precedingOp(s, bySeg, sepAfter);
  const prevCmd = argFile === null && (op === '|' || op === '|&') && prevSeg >= 0
    ? resolveCommand((bySeg.get(prevSeg) || []).filter((t) => t.kind === 'word')) : null;
  if (prevCmd) {
    const piped = judgeStdinWords(prevCmd.operands);
    if (piped) return piped;
  }

  // #6282: words from a source the guard cannot read (an arg file, `< list`, a printf it does not render) may name
  // a secret the sub-command then reads, so they are denied unless the sub-command takes none of them. So are words
  // split at a `-d` delimiter it cannot decode.
  const stdin = resolvedStdin(xargsStdinFrom) || NO_STDIN;
  const split = delimiter === null ? null : xargsDelimiter(delimiter);
  let unseen = { code: 'xargs-input-unseen', text: argFile };
  // An undecodable delimiter counts only with texts to split: a pipe from a stage it cannot know gives none anyway.
  if (argFile === null) unseen = stdin.unseen !== null ? { code: stdin.code, text: stdin.unseen } : { code: 'xargs-delimiter-undecodable', text: split === null && stdin.texts.length > 0 ? delimiter : null };
  if (unseen.text !== null) {
    if (!xargsSubTakesWords(subIsShell, subOperands, replaceStr)) return null;
    for (const w of operands.slice(0, subIdx)) if (operandNamesSecret(w.text)) return secretRead(w.text);
    return unseen;
  }
  // With no text to fill it from, a holder whose text before the replace string names a protected file or the start
  // of one may become one (`ls -A | xargs -I{} cat .env{}`).
  const holderHit = () => {
    if (replaceStr === null) return null;
    const held = heldSecretName(subIsShell, subOperands, replaceStr, depth, ctx);
    return held === null ? null : { code: 'xargs-input-unseen', text: held };
  };
  if (stdin.texts.length === 0) {
    const held = holderHit();
    if (held) return held;
  }
  // The words of a here-string, heredoc or knowable pipe source, as xargs may split them.
  const stdinWords = xargsStdinWords(stdin.texts, split);
  for (const w of stdinWords) if (operandNamesSecret(w.text)) return secretRead(w.text);
  const filled = filledReplaceRead(subIsShell ? [] : subOperands, replaceStr, stdinWords);
  if (filled) return filled;
  if (subIsShell) {
    const hit = scanXargsShellScripts(subOperands, replaceStr, stdinWords, depth, ctx);
    if (hit) return hit;
  }
  // A compound's joined output the guard may have missed (#6408 Major 1) is unseen, but only where every check above
  // and below finds nothing, so a command its flat texts or upstream operands block stays blocked.
  // A stdin with text the guard shows may also hold a stage's it cannot know (`{ echo x; ls -A; }`), so the holders
  // are filled with name pieces here too, after every check that blocked before (second security review).
  defer(() => {
    const held = stdin.texts.length > 0 ? holderHit() : null;
    if (held) return held;
    if (!stdin.unjoined || !xargsSubTakesWords(subIsShell, subOperands, replaceStr)) return null;
    for (const w of operands.slice(0, subIdx)) if (operandNamesSecret(w.text)) return secretRead(w.text);
    return { code: 'xargs-input-unseen', text: stdin.unjoined };
  });

  if (!prevCmd) return null;
  return filledReplaceRead(subIsShell ? [] : subOperands, replaceStr, prevCmd.operands);
}

// #5492: the stages piped into xargs, and its here-string or heredoc read as an echo of its words, each read by
// readXargsSource, failing closed where the sub-command takes piped words as options or scripts.
function xargsStagesRead(operands, subIdx, replaceStr, { resolvedSub, subBase, subOperands, subIsShell, subLaunches }, s, bySeg, sepAfter, depth, ctx, heredocs, hereStrings) {
  // The stage piped in, as before, and past a `cat` reading only stdin or a `tee`, the stage before it (#5492).
  const sources = pipeSources(s, bySeg, sepAfter, ctx);
  // The here-string or heredoc xargs reads its words from (#6433, above) is read again as an echo of its words
  // (#5492), for what the words alone do not show: `dd`'s `if=`, the fail-closed mention below, and the escapes an
  // echo decodes. Without `-a` only; with it, the shell above was given them instead.
  for (const text of gatherTexts([...heredocs.map(heredocTexts), hereStrings])) {
    charge(ctx, text.length * TOKEN_WORK);
    sources.push([{ text: 'echo' }, ...splitOutsideParams(text).map((t) => ({ text: t }))]);
  }
  if (!sources.length) return null;
  // #5492: piped words become options and scripts of git, an ssh client or a shell (`-c 'core.fsmonitor=…'`,
  // `-o ProxyCommand=…`, `-c '…'`), split by whichever of -I, -0, -d or -n xargs was given. Rather than model
  // that, fail closed: a pipe into one of them whose words mention a secret name anywhere is a read. So is one into
  // wrappers alone (`xargs -0 env`, `xargs sudo`), whose piped words are the command and its assignments.
  // So is one into an unknown command that launches one, named in its operands or in the piped words
  // (`echo 'sh -c …' | xargs ionice`).
  // A second xargs takes the piped words as the command it runs and that command's operands, as a shell does.
  const failClosed = subBase === 'git' || subBase === 'xargs' || SSH_CLIENTS.has(subBase) || subIsShell || subLaunches
    || (resolvedSub !== null && readsLauncherOperands(subBase)
      && sources.some((words) => words.some((w) => w.text.split(/\s+/).some(isLauncherWord))));
  const wrappersOnly = !resolvedSub || subBase === '';
  const subIsDd = DD_NAMES.has(subBase);
  let hit = readXargsSource(sources[0], failClosed, subIsShell, subOperands, replaceStr, depth, ctx, subIsDd);
  if (hit) return hit;
  if (wrappersOnly) {
    hit = mentionInSource(sources[0], ctx);
    if (hit) return hit;
  }
  for (const upstreamWords of sources.slice(1)) {
    hit = readXargsSource(upstreamWords, failClosed || wrappersOnly, subIsShell, subOperands, replaceStr, depth, ctx, subIsDd);
    if (hit) return hit;
  }
  // A wrapper-only sub-command's own assignments may take the rest of their value from the piped words.
  for (const w of wrappersOnly ? operands.slice(subIdx) : []) {
    const named = ASSIGNMENT_RE.test(w.text) && mentionedSecret(w.text);
    if (named) return secretRead(named);
  }
  return null;
}

// The scripts npx or npm runs (#5492): the value of `-c` (`-c=…` too) and of each config key npm runs as a command,
// `call` (`npm exec`), `shell` (`npm explore`), `browser` (`npm docs`, through a shell) and `editor` (`npm edit`), as
// a long option wherever it sits, spelled by any prefix of two or more letters since npm takes a unique one (`--edi`),
// or as an `npm_config_<key>` variable in scope, in any case. npm edit / config edit and explore also take editor and
// shell from EDITOR, VISUAL, SHELL or ComSpec. `npm explore`'s words after the package, `--` or not, are joined and
// run, so they, and failing closed all its words after `explore`, are a script. Every subcommand is read.
const NPM_RUNNERS = new Set(['npx', 'npm']);
const NPM_COMMAND_KEYS = ['call', 'shell', 'browser', 'editor'];
const NPM_LONG_OPTION_RE = /^--([a-z][a-z-]+)(?:=([\s\S]*))?$/;
const NPM_COMMAND_VAR_RE = /^npm_config_(call|shell|browser|editor)$/i;
const NPM_DEFAULT_VARS = ['EDITOR', 'VISUAL', 'SHELL', 'ComSpec'];
const NPM_DEFAULT_USERS = new Set(['edit', 'explore', 'config']);
function npmCallScripts(operands, ctx) {
  const scripts = [];
  for (let k = 0; k < operands.length; k++) {
    const t = operands[k].text;
    const option = NPM_LONG_OPTION_RE.exec(t);
    const commandValued = option !== null && NPM_COMMAND_KEYS.some((key) => key.startsWith(option[1]));
    if (commandValued && option[2] !== undefined) scripts.push(option[2]);
    else if ((commandValued || t === '-c') && k + 1 < operands.length) scripts.push(operands[k + 1].text);
    else if (t.startsWith('-c=')) scripts.push(t.slice(3));
  }
  const explore = operands.findIndex((w) => w.text === 'explore');
  if (explore !== -1) {
    const rest = operands.slice(explore + 1).map((w) => w.text);
    scripts.push(rest.join(' '));
    const positional = rest.filter((t) => t !== '--' && !t.startsWith('-'));
    scripts.push(positional.slice(1).join(' '));
  }
  for (const name of shellVarNames(ctx.shellVars, NPM_COMMAND_VAR_RE, ctx)) {
    for (const value of shellVarValues(ctx.shellVars, name, ctx)) scripts.push(value);
  }
  if (operands.some((w) => NPM_DEFAULT_USERS.has(w.text))) {
    for (const name of NPM_DEFAULT_VARS) for (const value of shellVarValues(ctx.shellVars, name, ctx)) scripts.push(value);
  }
  return scripts;
}

// pnpm exec / dlx (pnpx, pnx) under `-c` / `--shell-mode`, also inside a `-` cluster (`-rc`), run their command
// through a shell, and yarn exec (Berry) runs its words as a shell script (#5492): the words after the subcommand
// (all of them for pnpx and pnx, and for a pnpm whose subcommand is not found) but its options, joined and each on
// its own.
const PNPM_RUNNERS = new Set(['pnpm', 'pnpx', 'pnx']);
const YARN_RUNNERS = new Set(['yarn']);
function packageRunnerScripts(base, operands) {
  const texts = operands.map((w) => w.text);
  let from;
  if (YARN_RUNNERS.has(base)) {
    from = texts.indexOf('exec');
    if (from === -1) return [];
  } else {
    if (!texts.some((t) => t === '--shell-mode' || isOptionCluster(t, '-', 'c'))) return [];
    from = base.startsWith('pnpm') ? texts.findIndex((t) => t === 'exec' || t === 'dlx') : -1;
  }
  const rest = texts.slice(from + 1).filter((t) => !t.startsWith('-'));
  return [rest.join(' '), ...rest];
}

// dd's `if=` operand, naming the file dd reads (#5492).
const DD_NAMES = new Set(['dd']);
function ddInputNamesSecret(text) {
  return text.startsWith('if=') && operandNamesSecret(text.slice(3));
}

// One stage piped into xargs (scanXargsPipe): with `mention`, its words and what it writes checked for any mention
// of a secret name; then its operands as the file names the sub-command reads, and a shell sub-command's script.
// For a `dd` sub-command (`subIsDd`), an operand's `if=` value is the file dd reads (#5492).
function readXargsSource(upstreamWords, mention, subIsShell, subOperands, replaceStr, depth, ctx, subIsDd) {
  const stage = STAGE_OF.get(upstreamWords);
  if (mention) {
    const hit = mentionInSource(upstreamWords, ctx);
    if (hit) return hit;
  }
  // Every upstream operand is a candidate file name — the NON_READING
  // exemption is bypassed for it, but the `.env.example|…` suffix exemption in
  // isSecretBasename still holds.
  for (const prevCmd of commandReadings(upstreamWords)) {
    if (subIsShell) {
      // The shell's script comes from xargs itself: `… | xargs sh -c` runs each piped word (quote-removed) as the
      // script, and `xargs -I{} sh -c 'cat {}'` runs the script with the word substituted for `{}`.
      const hit = scanXargsShellScripts(subOperands, replaceStr, prevCmd.operands, depth, ctx);
      if (hit) return hit;
    }
    for (const w of prevCmd.operands) {
      if (operandNamesSecret(w.text)) return secretRead(w.text);
      // xargs removes quotes and backslashes from the words it reads on stdin, so `@".env"` reaches the
      // sub-command as `@.env` (#6114): the word is judged the way the sub-command receives it too.
      const received = xargsUnquoted(w.text);
      if (received !== w.text && operandNamesSecret(received)) return secretRead(w.text);
      if (subIsDd && (ddInputNamesSecret(w.text) || ddInputNamesSecret(received))) return secretRead(w.text);
    }
  }
  // xargs splits what it reads at blanks and newlines (#5492), so `echo 'x if=.env' | xargs dd` hands dd `if=.env`:
  // the stage's words, what it writes (a decoded `printf '\x2eenv'` included) and the heredocs and here-strings it
  // is given are each judged whole and piece by piece as an operand, as they are and unquoted, since any stage may
  // print its words (grep its pattern in the lines it matches, find or ls the names matching theirs), but not what a
  // `cat` of named files alone is given, which it never reads (`cat notes.txt <<EOF`, #5779). The split is
  // the same whatever xargs's options: under `-I` or `-0` xargs may keep a piece joined to the rest, which this
  // over-reads.
  const feeds = stage && !catsNamedFiles(stage.cmdWords) ? stage.feeds : NO_FEEDS;
  const texts = [...feeds.heredocs, ...feeds.hereStrings];
  for (const w of upstreamWords) texts.push(w.text);
  for (const written of reconstructedScripts(upstreamWords, ctx)) texts.push(written);
  for (const text of texts) {
    charge(ctx, text.length + 1);
    // Each piece of the blank split is judged as the word xargs hands on, its defaults read (#6132) unless a `${` in
    // it never closes: cut out of a default (`${x:-a`), it would fail closed. Where the text holds a `${`, a second
    // split keeps a blank inside a default (splitOutsideParams, as for xargs's here-string, #6433).
    const blank = XARGS_BLANK_RE.test(text);
    const split = [[blank ? text.split(XARGS_BLANKS_RE) : [text], blank ? blankPieceNamesSecret : operandNamesSecret]];
    if (blank && text.includes('${')) split.push([splitOutsideParams(text.replace(/\0/g, ' ')), operandNamesSecret]);
    for (const [pieces, names] of split) {
      for (const piece of pieces) {
        for (const received of new Set([piece, xargsUnquoted(piece)])) {
          if (names(received) || (subIsDd && ddInputNamesSecret(received))) return secretRead(received);
        }
      }
    }
  }
  // A filter stage, and every one back to the producer, fails closed as it does for a shell (#5492).
  if (stage && stage.filtered) {
    const hit = mentionInStage(stage, ctx);
    if (hit) return hit;
  }
  return null;
}

// Whether every reading of a stage is a `cat` of files it names outright: no `-`, fd path, expansion, glob or brace
// among its operands, any of which may be its stdin.
function catsNamedFiles(words) {
  const cmds = commandReadings(words);
  return cmds.length > 0 && cmds.every((cmd) => cmd.base === 'cat' && catReadsFilesOnly(cmd.operands)
    && !cmd.operands.some((w) => w.substituted || w.procsub !== undefined || /[$`*?[{]/.test(w.text)));
}
const XARGS_BLANK_RE = /[\s\0]/;
// operandNamesSecret for a piece of a blank split, whose `${` may have lost its `}` to the split: then the piece is
// judged as a plain word.
function blankPieceNamesSecret(piece) {
  for (let i = piece.indexOf('${'); i !== -1; i = piece.indexOf('${', i + 2)) {
    const close = paramCloseIndex(piece, i + 2);
    if (close === -1) return operandWordNamesSecret(piece);
    i = close - 1;
  }
  return operandNamesSecret(piece);
}
const XARGS_BLANKS_RE = /[\s\0]+/;

// A secret name a piped stage's words mention, as they are or as xargs unquotes them, or what it writes does.
function mentionInSource(upstreamWords, ctx) {
  for (const w of upstreamWords) {
    const named = mentionedSecret(w.text) || mentionedSecret(xargsUnquoted(w.text));
    if (named) return secretRead(named);
  }
  // What an echo / printf upstream writes, which printf may run together (`%s`) or spell with escapes.
  for (const written of reconstructedScripts(upstreamWords, ctx)) {
    const named = mentionedSecret(written);
    if (named) return secretRead(named);
  }
  return null;
}

// The first piece of `text` that names a secret, or null (#5492). Pieces are cut at whitespace, quotes, a
// backslash (printf's `\0` and `\n` separate words on their way to xargs -0 / -d) and the characters that end a
// word or an option name in a shell, an ssh option or a git config value. `/` stays inside a piece, so a piece is
// judged by its basename, and `.` does too, so `.env.example` keeps its exemption.
// A NUL (a decoded `\0`) splits too, read beside the split that keeps it inside a piece (`.env.example<NUL>x`).
const MENTION_SPLIT_RE = /[\s"'=:;,|&<>()`$!{}@\\]+/;
const MENTION_SPLIT_NUL_RE = /[\s"'=:;,|&<>()`$!{}@\\\0]+/;
function mentionedSecret(text) {
  const named = (piece) => piece !== '' && namesSecretOperand(piece);
  return text.split(MENTION_SPLIT_RE).find(named) || (text.includes('\0') && text.split(MENTION_SPLIT_NUL_RE).find(named)) || null;
}

// Whether filling every replace string in `text` with one piece of a protected name (`.`, `.e`, `nv`, …, or one led
// by `/`) names a protected file the piece alone does not: the text's own characters complete it (`{}nv`, `x/{}env`,
// `{}.env`). The whole name as the fill is the stdin's alone, which is not covered (`ls | xargs -I{} cat {}`).
const NAME_FRAGMENTS = (() => {
  const pieces = new Set(['']);
  for (const name of ['.env', '.secrets']) {
    for (let i = 0; i < name.length; i++) for (let j = i + 1; j <= name.length; j++) if (j - i < name.length) pieces.add(name.slice(i, j));
  }
  return [...pieces].flatMap((piece) => [piece, `/${piece}`]);
})();
function completesSecretName(text, replaceStr) {
  const parts = text.split(replaceStr);
  return NAME_FRAGMENTS.some((piece) => {
    const filled = parts.join(piece);
    return operandNamesSecret(filled) || curlWordOpensSecret(filled);
  });
}

// Whether `prefix` names a protected file or its last path piece begins one (`.e`, `config/.env`, `.env.`).
function startsSecretName(prefix) {
  if (prefix === '') return false;
  const piece = prefix.slice(prefix.lastIndexOf('/') + 1).toLowerCase();
  return operandNamesSecret(prefix) || (piece !== '' && (piece.startsWith('.env') || '.env'.startsWith(piece) || '.secrets'.startsWith(piece)));
}

// The word, or a shell's `-c` script, among `words` that holds `replaceStr` and may become a protected name with text
// the guard does not see, or null. A word: its text before the replace string names a protected file or the start of
// one (also after the `@` or `<` of a curl value), or a name's piece put there completes one. A script (#6408 Nit 1):
// filled with each piece, it is scanned as the script it becomes (`sh -c 'cat {}nv'` filled with `.e`).
function heldSecretName(isShell, words, replaceStr, depth, ctx) {
  if (!isShell) {
    const holders = words.filter((w) => w.text.includes(replaceStr));
    chargeScan(holders.reduce((n, w) => n + w.text.length + XARGS_WORD_WORK, 0) * NAME_FRAGMENTS.length);
    const holder = holders.find((w) => {
      const before = w.text.split(replaceStr)[0];
      return startsSecretName(before) || startsSecretName(before.slice(Math.max(before.lastIndexOf('@'), before.lastIndexOf('<')) + 1))
        || completesSecretName(w.text, replaceStr);
    });
    return holder ? holder.text : null;
  }
  const cIdx = words.findIndex((w) => DASH_C_RE.test(w.text));
  const script = cIdx === -1 ? undefined : words[cIdx + 1];
  if (replaceStr === '' || !script || !script.text.includes(replaceStr)) return null;
  chargeScan(NAME_FRAGMENTS.length * (script.text.length + XARGS_WORD_WORK));
  return scanXargsShellScripts(words, replaceStr, NAME_FRAGMENTS.map((text) => ({ text })), depth, ctx) ? script.text : null;
}

// #6282: each operand holding the replace string, filled with each word xargs reads as given and as xargs unquotes it,
// judged as the file it names (`xargs -I{} cat .{} <<< env` reads `.env`); null when none names a secret.
function filledReplaceRead(subOperands, replaceStr, words) {
  if (replaceStr === null) return null;
  const holders = subOperands.filter((w) => w.text.includes(replaceStr));
  if (holders.length === 0) return null;
  // Charged before the loop: every holder is filled with every word, twice, so the work is their product.
  let holderWork = 0;
  for (const holder of holders) holderWork += holder.text.length + XARGS_WORD_WORK;
  let wordChars = 0;
  for (const w of words) wordChars += w.text.length;
  chargeScan(2 * (words.length * holderWork + holders.length * wordChars));
  for (const holder of holders) {
    for (const w of words) {
      for (const word of [w.text, xargsUnquoted(w.text)]) {
        const text = holder.text.split(replaceStr).join(word);
        if (operandNamesSecret(text)) return secretRead(text);
      }
    }
  }
  return null;
}

// #6282: whether `sub` can read a file the words xargs adds name: any command but one that reads nothing (the
// caller's test), and a shell unless its `-c` script is literal and holds no replace string (`sh -c 'echo hi'`).
function xargsSubTakesWords(subIsShell, subOperands, replaceStr) {
  if (!subIsShell) return true;
  const cIdx = subOperands.findIndex((w) => DASH_C_RE.test(w.text));
  if (cIdx === -1) return true;
  // The script is the first word after the shell's options (`sh -c -e '…'`, `sh -c -- '…'`, `sh -c -o x '…'`).
  let k = cIdx + 1;
  while (k < subOperands.length && /^[-+]/.test(subOperands[k].text)) {
    const option = subOperands[k++].text;
    if (option === '--') break;
    if (SHELL_VALUE_FLAGS.has(option)) k++;
  }
  const script = subOperands[k];
  return !script || SCRIPT_TAKES_WORDS_RE.test(script.text) || SCRIPT_TAKES_WORDS_RE.test(script.text.replace(/["']/g, ''))
    || (replaceStr !== null && script.text.includes(replaceStr));
}
// A script that expands words, re-reads text (source, `.`, eval, exec, /dev/stdin, /dev/fd) or holds an escape
// a printf or echo in it may turn into one (`printf "cat \x241" | source /dev/stdin`).
const SCRIPT_TAKES_WORDS_RE = /[$`\\]|(?<![\w./-])(?:source|eval|exec|\.)(?![\w./-])|\/dev\/(?:stdin|fd)/;

// #6282: xargs's stdin, as the guard models it. A stdin is { texts, unseen, code }: the texts xargs may read its
// words from, or, with `unseen` set, a source the guard cannot render exactly, on which a sub-command that reads
// files is denied with `code`. A stage whose output is not knowable at all (`cat list`, `find .`) gives no texts:
// those names are not covered, since denying them would deny every `find … | xargs`.
const NO_TEXTS = { texts: [], unseen: null };
const PASSES_STDIN = { texts: [], unseen: null, passes: true };
const unseenStdin = (text, code = 'xargs-input-unseen') => ({ texts: [], unseen: text, code });
// An expansion the guard does not perform, in a word or an unquoted heredoc body (`$(cat list)`, `$X`, a backtick,
// a `<( )` word, a brace); a word whose substitution left no text is named `$( )`. A glob is the documented gap.
const EXPANDS_RE = /[$`]/;
const expands = (w) => w.substituted || w.braced || w.procsub !== undefined || EXPANDS_RE.test(w.text);
const expandedText = (w) => (w.substituted && !EXPANDS_RE.test(w.text) ? `${w.text}$( )` : w.text);

// The stdin of segment `s`: its own redirects, else a pipe into it, else `fallback` (what an enclosing group, loop,
// `exec`, shell or function gives it).
function segmentStdin(s, ctx, fallback) {
  const own = ownStdin(s, ctx);
  if (own !== null) return own;
  const piped = pipedStdin(s, ctx);
  return piped !== null ? piped : fallback;
}

// What segment `s`'s own redirects give fd 0: an input redirect (unseen), or its here-strings and heredoc bodies.
// Memoized per scan in ctx.own: the groups, the nested bodies and each segment all ask for it.
function ownStdin(s, ctx) {
  if (ctx.own.has(s)) return ctx.own.get(s);
  const redirected = stdinRedirect(ctx.bySeg.get(s) || []);
  const own = redirected !== null ? unseenStdin(redirected) : segmentFeeds(s, ctx.bySeg);
  ctx.own.set(s, own);
  return own;
}

// The texts segment `s`'s here-strings and heredocs feed fd 0, null for none, unseen when one holds an expansion
// (a `<( )` here-string word too); a heredoc whose delimiter is quoted is literal.
function segmentFeeds(s, bySeg) {
  const segTokens = bySeg.get(s) || [];
  const texts = [];
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    const target = segTokens[k + 1];
    if (t.kind !== 'op' || t.dup || !t.text.endsWith('<<<') || !target || target.kind !== 'word') continue;
    if (expands(target)) return unseenStdin(expandedText(target));
    texts.push(target.text);
  }
  for (const h of (heredocBodiesBySegMap.get(bySeg) || new Map()).get(s) || []) {
    if (!h.quoted && EXPANDS_RE.test(h.text)) return unseenStdin(h.text);
    // The body as the shell hands it on as well (#6408 Major 2): unquoted, `\<newline>` is removed and `\\` read as
    // `\`, so `.e\<newline>nv` is `.env`. `\$` and `` \` `` cannot reach here: the test above denies the raw text.
    texts.push(...heredocTexts(h));
  }
  return texts.length > 0 ? { texts, unseen: null } : null;
}

// The stdin a pipe into segment `s` gives it, or null when none does: what the stage before it writes, through any
// `cat` or `tee` that passes its own stdin on, and all of a group's, loop's or conditional's output when one ends
// there. Memoized per scan, so a long chain is walked once.
function pipedStdin(s, ctx) {
  if (ctx.piped.has(s)) return ctx.piped.get(s);
  ctx.piped.set(s, null);
  const prevSeg = ctx.prevWorded[s];
  const op = ctx.opSince[s];
  const result = (op === '|' || op === '|&') && prevSeg >= 0 ? upstreamOutput(prevSeg, s, ctx) : null;
  ctx.piped.set(s, result);
  return result;
}

// #5779: the words a printf, echo, tee or bare cat in front of xargs feeds it, and the curl it runs. Each xargs
// call site runs this after the main xargs scan and blocks on either's hit.
function scanXargsPipeWords(operands, s, bySeg, sepAfter, depth, _reading, ctx) {
  const options = xargsSubCommand(operands);
  if (options.subIdx === -1) return null; // no sub-command: xargs defaults to echo
  // The sub-command is resolved through the same wrappers a top-level command is (`xargs sudo sh -c '…'`,
  // `xargs timeout 5 sh -c '…'`, `xargs env sh -c '…'`, #6114); nothing but wrappers left reads as the bare word.
  const resolvedSub = resolveCommand(operands.slice(options.subIdx));
  // Its prefix's variables are in scope for the scripts it runs, as in scanXargsSub (#5492).
  const saved = ctx.shellVars;
  ctx.shellVars = shellVarFrame(saved, resolvedSub ? resolvedSub.assigns : NO_WORDS);
  try {
    return xargsPipeWordsRead(operands, options, resolvedSub, s, bySeg, sepAfter, depth, ctx);
  } finally {
    ctx.shellVars = saved;
  }
}

function xargsPipeWordsRead(operands, { subIdx, argFile }, resolvedSub, s, bySeg, sepAfter, depth, ctx) {
  const curl = xargsCurlTarget(operands); // the curl it runs, past the wrappers resolveCommand unwraps (#5779)
  const writtenBase = programName(operands[subIdx].text);
  const subBase = resolvedSub ? resolvedSub.base : writtenBase;
  const subOperands = resolvedSub ? resolvedSub.operands : operands.slice(subIdx + 1);
  const subIsShell = SHELL_INTERPRETERS.has(subBase);
  // An arg file other than stdin gives xargs its words, so the piped words are not its arguments. One named in
  // STDIN_PATHS is the pipe, and its words are read as with no arg file.
  if (argFile !== null && !STDIN_PATHS.has(xargsUnquoted(argFile))) return null;
  // The exemption stays keyed on the word as written: a wrapper in front (`xargs sudo ls`) does not make a
  // command that reads nothing exempt where it was not before, so nothing denied earlier is allowed now.
  if (curl === null && NON_READING_COMMANDS.has(writtenBase) && !addedWordsAreRead(subBase, subOperands, xargsReplaceStrs(operands, subIdx))) {
    return null;
  }
  // The words xargs reads on stdin: every one is a candidate file name — the NON_READING exemption is bypassed for it,
  // but the `.env.example|…` suffix exemption in isSecretBasename still holds.
  const judgeStdinWords = (words) => {
    if (subIsShell) {
      // The shell's script comes from xargs itself: `… | xargs sh -c` runs each piped word (quote-removed) as the
      // script, and `xargs -I{} sh -c 'cat {}'` runs the script with the word substituted for `{}`.
      const hit = scanXargsShellScripts(subOperands, xargsReplaceStrs(operands, subIdx), words, depth, ctx);
      if (hit) return hit;
    }
    // Each word as written and as xargs hands it on, kept per word list (pipedWordsReadSecret).
    return pipedWordsReadSecret(words, false, false);
  };
  const { hereWords, bodyWords } = ownFeedWords(s, bySeg);

  // A here-string feeds xargs its text as stdin (#6433): each word of it is a candidate.
  if (hereWords.length) {
    const hit = judgeStdinWords(hereWords);
    if (hit) return hit;
  }
  // A heredoc is stdin the same way: its body's words are the names xargs reads.
  if (bodyWords.length) {
    const hit = judgeStdinWords(bodyWords);
    if (hit) return hit;
  }

  const fed = xargsFedReadsSecret(operands, subIdx, subIsShell ? subOperands : null, s, bySeg, sepAfter, curl, depth, ctx);
  if (fed) return fed;

  const { op, prevSeg } = xargsPrecedingOp(s, bySeg, sepAfter);
  if (op !== '|' && op !== '|&') return null;
  if (prevSeg < 0) return null;

  const prevCmd = upstreamCommand(prevSeg, bySeg);
  if (!prevCmd) return null;
  const printer = xargsPrinter(prevSeg, bySeg, sepAfter);
  if (subIsShell) {
    // The shell's script comes from xargs itself: `… | xargs sh -c` runs each piped word (quote-removed) as the
    // script, and `xargs -I{} sh -c 'cat {}'` runs the script with the word substituted for `{}`.
    const hit = pipedShellScriptsRead(operands, subIdx, subOperands, prevCmd, printer, depth, ctx);
    if (hit) return hit;
  }
  return xargsPipedReadsSecret(operands, prevCmd, curl, printer);
}

// The block for a word piped into `xargs … SHELL -c` that the shell runs as
// its script or with the word put into it (scanXargsShellScripts), or null:
// the upstream command's words as written, then the words a printf or echo
// prints (printedWords: `printf 'env\n' | xargs -I{} sh -c 'cat .{}'`), also
// when a `tee` or a bare `cat` passes them on (xargsPrinter).
function pipedShellScriptsRead(operands, subIdx, subOperands, prev, printer, depth, ctx) {
  const replaceStrs = xargsReplaceStrs(operands, subIdx);
  return scanXargsShellScripts(subOperands, replaceStrs, prev.operands, depth, ctx)
    || (printer !== null && scanXargsShellScripts(subOperands, replaceStrs, printedWords(printer, operands, xargsCommandIndex(operands, 0, operands.length)), depth, ctx))
    || null;
}

// The printf or echo whose output an xargs reads from segment `prevSeg`: that
// segment's command, or the one upstream of each `tee` or bare `cat` that
// passes its stdin on (passesStdinOn: `printf 'env\n' | tee f | xargs …`),
// or null. It is found once per segment, and each segment walked is charged to
// the reader budget.
const xargsPrinterBySegMap = new WeakMap();
function xargsPrinter(prevSeg, bySeg, sepAfter) {
  let found = xargsPrinterBySegMap.get(bySeg);
  if (!found) xargsPrinterBySegMap.set(bySeg, (found = new Map()));
  if (!found.has(prevSeg)) found.set(prevSeg, findXargsPrinter(prevSeg, bySeg, sepAfter));
  return found.get(prevSeg);
}
function findXargsPrinter(prevSeg, bySeg, sepAfter) {
  let seg = prevSeg;
  for (;;) {
    const cmd = upstreamCommand(seg, bySeg);
    if (!cmd) return null;
    if (cmd.base === 'printf' || cmd.base === 'echo') return cmd;
    const tokens = bySeg.get(seg) || [];
    chargeReader(tokens.length);
    // One given a heredoc or here-string prints that, not the pipe (xargsFedText reads it).
    const fed = ((heredocBodiesBySegMap.get(bySeg) || new Map()).get(seg) || []).length > 0 || hereStringTargets(tokens).length > 0;
    if (fed || !passesStdinOn(commandWords(tokens))) return null;
    const { op, prevSeg: up } = precedingOp(seg, bySeg, sepAfter);
    if (!((op === '|' || op === '|&') && up >= 0)) return null;
    seg = up;
  }
}

// precedingOp for an xargs segment, found once per segment: `find` runs many
// xargs in one segment, and precedingOp walks every wordless segment before it.
const xargsPrecedingOpBySegMap = new WeakMap();
function xargsPrecedingOp(s, bySeg, sepAfter) {
  let found = xargsPrecedingOpBySegMap.get(bySeg);
  if (!found) xargsPrecedingOpBySegMap.set(bySeg, (found = new Map()));
  if (!found.has(s)) found.set(s, precedingOp(s, bySeg, sepAfter));
  return found.get(s);
}

// The command of segment `prevSeg`, resolved once per segment: `find` runs
// many xargs in one segment, and each reads the same piped words, so the
// readings of those words (pipedWordsReadSecret, certOptionPiped) are kept by
// the word list this returns.
const upstreamCommandBySegMap = new WeakMap();
function upstreamCommand(prevSeg, bySeg) {
  let found = upstreamCommandBySegMap.get(bySeg);
  if (!found) upstreamCommandBySegMap.set(bySeg, (found = new Map()));
  if (!found.has(prevSeg)) found.set(prevSeg, resolveCommand((bySeg.get(prevSeg) || []).filter((t) => t.kind === 'word')));
  return found.get(prevSeg);
}

// The curl that `xargs` runs, as { runs, subCmd } (the index of the command
// xargs runs, and of the curl behind its wrappers), or null. The xargs-to-curl
// reading lives in this helper and the next, not in scanXargsPipe, so that
// function's stack frame stays next's size: it is on the stack under a piped
// sub-shell's scan (see curlOperandOpensSecret).
function xargsCurlTarget(operands) {
  const runs = xargsCommandIndex(operands, 0, operands.length);
  const subCmd = runs === -1 ? -1 : launchedCommandIndex(operands, runs, operands.length);
  return subCmd !== -1 && CURL_COMMANDS.has(commandName(operands[subCmd].text)) ? { runs, subCmd } : null;
}

// The block for a piped word that names a secret the xargs sub-command
// reads (secretRead), or null. `prev` is the upstream command: its operands
// are the piped words as written, and the words `printer` prints are judged
// too (printedWords): `prev` itself where it is `printf` or `echo`, or one
// upstream of a `tee` or bare `cat` (xargsPrinter).
function xargsPipedReadsSecret(operands, prev, curl, printer = prev) {
  const piped = prev.operands;
  // They become curl's arguments when that command is curl: `xargs sudo curl`.
  // A piped word is a cert option's value where the sub-command's cert option
  // has its value slot open to the input: the option is the last word (xargs
  // appends the input), or its value holds the replace string
  // (`xargs -I{} curl --cert {}`, `-E{}`).
  const toCurl = curl !== null;
  const subCmd = toCurl ? curl.subCmd : -1;
  const rep = toCurl ? xargsReplaceString(operands, 0, curl.runs) : null;
  let certPiped = false;
  for (let k = toCurl ? subCmd + 1 : operands.length; k < operands.length && !certPiped; k++) {
    const t = operands[k].text;
    const v = curlAttachedCertValue(t);
    if (rep !== null && v !== null && v.includes(rep)) certPiped = true;
    else if (curlTakesCertValue(t)) {
      const next = operands[k + 1];
      certPiped = rep === null ? !next : next !== undefined && next.text.includes(rep);
    }
  }
  // And where a piped word is such an option put in by the replace string, the
  // sub-command word after that string is its value
  // (`printf -E | xargs -I{} curl {} f:pw`), quoted or not (`echo '"-E"'`).
  const printed = printer === null ? [] : printedWords(printer, operands, toCurl ? curl.runs : xargsCommandIndex(operands, 0, operands.length));
  if (toCurl && rep !== null && (certOptionPiped(piped) || certOptionPiped(printed))) {
    for (let k = subCmd + 1; k + 1 < operands.length; k++) {
      if (operands[k].text.includes(rep) && curlCertValueOpensSecret(operands[k + 1].text)) return secretRead(curlOpened);
    }
  }
  return pipedWordsReadSecret(piped, toCurl, certPiped) || pipedWordsReadSecret(printed, toCurl, certPiped);
}

// Whether one of `words` is a cert option, as written or as xargs hands it
// on, kept per word list.
const certOptionPipedByWords = new WeakMap();
function certOptionPiped(words) {
  if (!certOptionPipedByWords.has(words)) {
    certOptionPipedByWords.set(words, words.some((w) => curlTakesCertValue(w.text) || curlTakesCertValue(xargsUnquoted(w.text))));
  }
  return certOptionPipedByWords.get(words);
}

// The block for one of `words`, piped into xargs, that names a secret its
// sub-command reads (curl's when `toCurl`), or null; kept per word list and
// flags, since each xargs that `find` runs reads the same words.
const pipedWordsVerdicts = new WeakMap();
function pipedWordsReadSecret(words, toCurl, certPiped) {
  let found = pipedWordsVerdicts.get(words);
  if (!found) pipedWordsVerdicts.set(words, (found = new Map()));
  const key = (toCurl ? 2 : 0) + (certPiped ? 1 : 0);
  if (!found.has(key)) found.set(key, findPipedWordSecret(words, toCurl, certPiped));
  return found.get(key);
}
function findPipedWordSecret(words, toCurl, certPiped) {
  for (let j = 0; j < words.length; j++) {
    const w = words[j];
    if (operandNamesSecret(w.text)) return secretRead(w.text);
    // xargs removes quotes and backslashes from the words it reads on stdin, so `@".env"` reaches the
    // sub-command as `@.env` (#6114): the word is judged the way the sub-command receives it too.
    const received = xargsUnquoted(w.text);
    if (received !== w.text && operandNamesSecret(received)) return secretRead(w.text);
    if (!toCurl) continue;
    if (curlWordOpensSecret(w.text) || curlCertOpensSecret(words, j)) return secretRead(curlOpened);
    // curl reads the quote-removed word's value too (`-d@".env"`, `--cert ".env":pw`).
    if (received !== w.text && (curlWordOpensSecret(received) || (certPiped && curlCertValueOpensSecret(received)))) return secretRead(curlOpened);
    if (curlCertOpensSecretUnquoted(words, j)) return secretRead(curlOpened);
    if (certPiped && curlCertValueOpensSecret(w.text)) return secretRead(curlOpened);
  }
  return null;
}

// curlCertOpensSecret over the words as xargs hands them on, quotes and
// backslashes removed (`--cert ".env":pw`, `-E .env\:pw`); false where neither
// word had any to remove, which curlCertOpensSecret has already judged.
function curlCertOpensSecretUnquoted(words, k) {
  const t = xargsUnquoted(words[k].text);
  const prev = k > 0 ? xargsUnquoted(words[k - 1].text) : null;
  if (t === words[k].text && (prev === null || prev === words[k - 1].text)) return false;
  let v = curlAttachedCertValue(t);
  if (v === null && prev !== null && curlTakesCertValue(prev)) v = t;
  return v !== null && curlCertValueOpensSecret(v);
}

// The text an xargs in segment `s` reads on stdin from a here-string or a
// heredoc: its own (`xargs cat <<< .env`, `xargs curl x <<EOF`), or one that a
// bare `cat` upstream prints, through any `tee` or bare `cat` that passes it
// on (`cat <<EOF | xargs curl x`), as { text, own }, `own` true for the
// first; null for any other stdin. A pipe from printf or echo is read as
// printedWords reads it, and a file (`xargs cat < list`) is not read.
// It is found once per segment (xargsFedTextBySegMap): `find` runs many xargs
// in one segment, and each would walk the same tokens again.
const CAT_SHOW_ENDS_RE = /^-(?:[a-zA-Z]*[AeE]|-show-[ae])/;
const xargsFedTextBySegMap = new WeakMap();
function xargsFedText(s, bySeg, sepAfter) {
  let found = xargsFedTextBySegMap.get(bySeg);
  if (!found) xargsFedTextBySegMap.set(bySeg, (found = new Map()));
  if (!found.has(s)) found.set(s, findXargsFedText(s, bySeg, sepAfter));
  return found.get(s);
}
function findXargsFedText(s, bySeg, sepAfter) {
  const own = segmentFedText(s, bySeg);
  if (own !== null) return { text: own, own: true };
  let seg = s;
  let ends = false; // a cat on the way ends each line it prints with a `$`
  for (;;) {
    const { op, prevSeg } = precedingOp(seg, bySeg, sepAfter);
    if (!((op === '|' || op === '|&') && prevSeg >= 0)) return null;
    const cmd = resolveCommand(commandWords(bySeg.get(prevSeg) || []));
    if (!cmd || (cmd.base !== 'cat' && cmd.base !== 'tee')) return null;
    ends = ends || (cmd.base === 'cat' && cmd.operands.some((w) => CAT_SHOW_ENDS_RE.test(w.text)));
    const fed = segmentFedText(prevSeg, bySeg);
    if (fed !== null) {
      if (cmd.base === 'cat' && catReadsFilesOnly(cmd.operands)) return null;
      return { text: ends ? fed.replace(/\n|$/g, '$$$&') : fed, own: false };
    }
    if (cmd.base === 'cat' && !cmd.operands.every((w) => w.text.startsWith('-'))) return null;
    seg = prevSeg;
  }
}

// The heredoc bodies and here-string words given to segment `s`, joined, or
// null. Each token walked is charged to the reader budget.
function segmentFedText(s, bySeg) {
  chargeReader((bySeg.get(s) || []).length);
  const bodies = (heredocBodiesBySegMap.get(bySeg) || new Map()).get(s) || [];
  const parts = gatherTexts([...bodies.map(heredocTexts), hereStringTargets(bySeg.get(s) || [])]);
  return parts.length > 0 ? joinTexts(parts) : null;
}

// The block for a word xargs reads from the text xargsFedText finds, read as
// a piped word is (xargsPipedReadsSecret), and as a shell's script when xargs
// runs a shell (`shellOperands`, else null); null when there is no such text.
// Each character is charged to the reader budget for the words cut from it,
// as printed text is (PRINTED_WORD_COST).
function xargsFedReadsSecret(operands, subIdx, shellOperands, s, bySeg, sepAfter, curl, depth, ctx) {
  const words = xargsFedWords(operands, s, bySeg, sepAfter, curl !== null ? curl.runs : xargsCommandIndex(operands, 0, operands.length));
  if (words === null) return null;
  const hit = shellOperands === null ? null : scanXargsShellScripts(shellOperands, xargsReplaceStrs(operands, subIdx), words, depth, ctx);
  return hit || xargsPipedReadsSecret(operands, { base: '', operands: words }, curl);
}

// The words of segment `s`'s own here-strings and heredoc bodies, as { hereWords, bodyWords }, found once per
// segment.
const ownFeedWordsBySegMap = new WeakMap();
function ownFeedWords(s, bySeg) {
  let found = ownFeedWordsBySegMap.get(bySeg);
  if (!found) ownFeedWordsBySegMap.set(bySeg, (found = new Map()));
  if (!found.has(s)) {
    found.set(s, {
      hereWords: gatherTexts([hereStringTargets(bySeg.get(s) || [])]).flatMap((text) => splitOutsideParams(text)).map((text) => ({ text })),
      bodyWords: gatherTexts(((heredocBodiesBySegMap.get(bySeg) || new Map()).get(s) || []).map(heredocTexts))
        .flatMap((body) => splitOutsideParams(body)).map((text) => ({ text })),
    });
  }
  return found.get(s);
}

// What a knowable `printf` or `echo` upstream of xargs prints, cut into the
// words xargs could read from it, as { text } objects; [] for any other
// command. The words as written miss what only the printing makes: the
// escapes in printf's format and in its `%b` arguments, and in echo's operands
// (`printf -- '-d\n@.env\n' | xargs curl x`, `printf '.env\n' | xargs cat`).
// The text is cut at blanks, newlines and NULs and at a `-d` delimiter, and
// each line counts as a word too (`-I`, `-L`), which is every way xargs splits
// it and more, so a reading this adds can deny a command xargs would hand an
// argument other than the one judged; the words as written are still judged
// (xargsPipedReadsSecret), so nothing denied before is allowed now. echo's
// escapes are decoded under `-e` only. The printed text is
// charged to the reader budget (chargeReader), since printf repeats its format
// while arguments are left.
const printedWordsByPrev = new WeakMap();
function printedWords(prev, operands, runs) {
  if (prev.base !== 'printf' && prev.base !== 'echo') return [];
  let found = printedWordsByPrev.get(prev);
  if (!found) {
    found = { text: prev.base === 'printf' ? printfWords(prev.operands) : echoOutput(prev.operands), cuts: new Map() };
    printedWordsByPrev.set(prev, found);
  }
  if (found.text === null) return [];
  const to = runs === -1 ? operands.length : runs;
  const key = JSON.stringify([xargsDelimiterOption(operands, to), xargsReplaceString(operands, 0, to) !== null]);
  if (!found.cuts.has(key)) {
    // Each cut after the first is charged as the first was when it was printed.
    if (found.cuts.size > 0) chargeReader(found.text.length * (1 + PRINTED_WORD_COST));
    found.cuts.set(key, xargsReadWords(found.text, operands, runs));
  }
  return found.cuts.get(key);
}

// The words xargs could read from `text` on its stdin, cut as printedWords
// describes, as { text } objects. `runs` is the index of the command xargs
// runs in `operands`, or -1.
function xargsReadWords(text, operands, runs) {
  const to = runs === -1 ? operands.length : runs;
  const delimiter = xargsDelimiterOption(operands, to);
  const lines = xargsReplaceString(operands, 0, to) !== null;
  // The text was charged as it was printed (printfOutput, echoOutput); under
  // -I its lines are judged as words too, and are charged again for that.
  if (lines) chargeReader(text.length * PRINTED_WORD_COST);
  // Blanks, and the delimiter -d names, end a word; a newline or a NUL ends a line too.
  const sep = delimiter === null ? /[ \t]/ : new RegExp(`[ \t${delimiter.replace(/[\\\]^-]/g, '\\$&')}]`);
  const words = [];
  const cut = (part) => { if (part !== '') words.push({ text: part }); };
  for (const line of text.split(/[\n\0]/)) {
    const pieces = line.split(sep);
    // A line is a word of its own only under -I, and only where it holds more than one piece.
    if (lines && pieces.length > 1) cut(line.replace(/^[ \t]+/, ''));
    for (const piece of pieces) cut(piece);
  }
  return words;
}

// The reader-budget charge per character of printed text, on top of one for
// printing it, for judging the words cut from it (printedWords): each is read
// as an operand and, under curl, as a -F value under three grammars and as an
// @file value. At this rate a line whose printed text could hold the most
// words is denied as too complex in well under a second, before the text is
// held whole.
const PRINTED_WORD_COST = 16;

// What the printf `operands` prints for xargs to read, or null when it is given no format or its first word is an option.
// Each use of the format is charged to the reader budget, and the text it printed at PRINTED_WORD_COST.
function printfWords(operands) {
  const texts = operands.map((w) => w.text);
  // bash and zsh read a first word starting with `-` as an option, and print
  // nothing for it: `-v var` prints into a variable, any other is refused.
  if (texts.length && texts[0] !== '--' && texts[0].length > 1 && texts[0][0] === '-') return null;
  if (texts[0] === '--') texts.shift();
  return texts.length ? printfOutput(texts, chargeReader, (n) => chargeReader(n * (1 + PRINTED_WORD_COST))) : null;
}

// What printf prints for `texts`, its format and arguments (bash's builtin: escapes in the format,
// `%s`/`%q`/`%b`/`%c` conversions with a precision, the format repeated while
// arguments are left, `%(fmt)T`'s text). A numeric
// conversion prints a number, which names no file, so it is read as `0`; a
// conversion bash refuses ends the output, as bash's error does. The one reader of a printf's output but the stdin
// model's (printedText): a shell's and xargs's stages read it through scriptsWritten (#5492), xargs's words through
// printfWords (#5779), each charging its own budget: `onPass` is called with the format's length before each use of it,
// `onPrinted` with the characters it printed after.
function printfOutput([format, ...args], onPass, onPrinted = () => {}) {
  let out = '';
  let a = 0;
  const charged = (start) => onPrinted(out.length - start);
  for (;;) {
    onPass(format.length);
    const from = a;
    const start = out.length;
    let k = 0;
    while (k < format.length) {
      const ch = format[k];
      if (ch === '\\') {
        const e = printfEscape(format, k, 'format');
        out += e.text;
        k = e.next;
        continue;
      }
      if (ch !== '%') { out += ch; k++; continue; }
      let j = k + 1;
      if (format[j] === '%') { out += '%'; k = j + 1; continue; }
      while (j < format.length && "-+ #0'".includes(format[j])) j++;
      if (format[j] === '*') { a++; j++; } else while (j < format.length && format[j] >= '0' && format[j] <= '9') j++;
      let precision = -1;
      if (format[j] === '.') {
        j++;
        // A negative `*` precision is taken as none, as bash takes it.
        if (format[j] === '*') { precision = parseInt(args[a] || '0', 10) || 0; if (precision < 0) precision = -1; a++; j++; } else {
          const p = j;
          while (j < format.length && format[j] >= '0' && format[j] <= '9') j++;
          precision = parseInt(format.slice(p, j) || '0', 10);
        }
      }
      while (j < format.length && 'hlLjzt'.includes(format[j])) j++;
      // `%(fmt)T` prints the time as strftime writes `fmt`: its text as it is,
      // each conversion a number or a name of the date, read as `0`.
      if (format[j] === '(') {
        const close = format.indexOf(')T', j);
        if (close === -1) { charged(start); return out; }
        out += format.slice(j + 1, close).replace(/%(.?)/g, (m, c) => (c === '%' ? '%' : '0'));
        a++;
        k = close + 2;
        continue;
      }
      const conv = format[j];
      const arg = a < args.length ? args[a] : '';
      const cutTo = (t) => (precision >= 0 ? t.slice(0, precision) : t);
      if (conv === 's' || conv === 'q' || conv === 'Q') { out += cutTo(arg); a++; } else if (conv === 'b') {
        const e = printfEscapes(arg, 'b');
        out += cutTo(e.text);
        a++;
        if (e.stop) { charged(start); return out; }
      } else if (conv === 'c') { out += arg.slice(0, 1); a++; } else if (conv !== undefined && 'diouxXeEfFgGaA'.includes(conv)) {
        out += '0';
        a++;
      } else {
        charged(start);
        return out;
      }
      k = j + 1;
    }
    charged(start);
    if (a >= args.length || a === from) break;
  }
  return out;
}

// What echo prints for `operands`: its leading `-n`/`-e`/`-E` words are
// options, and its escapes are decoded when the last of `-e`/`-E` is `-e`.
function echoOutput(operands) {
  let start = 0;
  let decode = false;
  while (start < operands.length && /^-[neE]+$/.test(operands[start].text)) {
    const t = operands[start].text;
    const e = t.lastIndexOf('e');
    const E = t.lastIndexOf('E');
    if (e !== -1 || E !== -1) decode = e > E;
    start++;
  }
  const text = operands.slice(start).map((w) => w.text).join(' ');
  chargeReader(text.length * (1 + PRINTED_WORD_COST));
  return decode ? printfEscapes(text, 'echo').text : text;
}

// `text` with its backslash escapes decoded, as { text, stop }, the way bash
// decodes them for `mode`: 'format', printf's format (`\nnn` octal, `\c`
// kept); 'echo', echo -e's operands (`\0nnn` octal); 'b', a printf `%b`
// argument, and the operands of a dash or zsh echo (`\0nnn` and `\nnn` octal).
// Under 'echo' and 'b' a `\c` ends all output (stop) and `\"`, `\'` and `\?`
// keep their backslash.
function printfEscapes(text, mode) {
  let out = '';
  let k = 0;
  while (k < text.length) {
    if (text[k] !== '\\') { out += text[k++]; continue; }
    if (mode !== 'format' && text[k + 1] === 'c') return { text: out, stop: true };
    const e = printfEscape(text, k, mode);
    out += e.text;
    k = e.next;
  }
  return { text: out, stop: false };
}

const PRINTF_ESCAPES = new Map([
  ['a', '\x07'], ['b', '\b'], ['e', '\x1b'], ['E', '\x1b'], ['f', '\f'], ['n', '\n'], ['r', '\r'],
  ['t', '\t'], ['v', '\v'], ['\\', '\\'],
]);

// The escape at text[k] (a backslash) under `mode` (printfEscapes): { text,
// next }. An escape bash does not know keeps its backslash.
function printfEscape(text, k, mode) {
  const c = text[k + 1];
  if (c === undefined) return { text: '\\', next: k + 1 };
  const simple = PRINTF_ESCAPES.get(c);
  if (simple !== undefined) return { text: simple, next: k + 2 };
  if (mode === 'format' && (c === '"' || c === "'" || c === '?')) return { text: c, next: k + 2 };
  const octal = (ch) => ch !== undefined && ch >= '0' && ch <= '7';
  if (mode === 'echo' ? c === '0' : octal(c)) {
    let j = mode !== 'format' && c === '0' ? k + 2 : k + 1;
    let v = 0;
    for (let n = 0; n < 3 && octal(text[j]); n++) v = v * 8 + (text.charCodeAt(j++) - 48);
    return { text: String.fromCharCode(v & 0xff), next: j };
  }
  const hexMax = c === 'x' ? 2 : c === 'u' ? 4 : c === 'U' ? 8 : 0;
  if (hexMax > 0) {
    let j = k + 2;
    let v = 0;
    while (j - k - 2 < hexMax && /[0-9A-Fa-f]/.test(text[j] || '')) v = v * 16 + parseInt(text[j++], 16);
    if (j === k + 2) return { text: '\\' + c, next: k + 2 };
    return { text: v <= 0x10ffff ? String.fromCodePoint(v) : '', next: j };
  }
  return { text: '\\' + c, next: k + 2 };
}

// The delimiter xargs's `-d` / `--delimiter` (any unambiguous prefix) sets
// among its options operands[0..to), as GNU xargs reads them (one character, or
// a C escape), or null.
function xargsDelimiterOption(operands, to) {
  let d = null;
  for (let m = 0; m < to; m++) {
    const t = operands[m].text;
    if (t === '--' || t.length < 2 || t[0] !== '-') break;
    let v = null;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      if (name.length >= 3 && '--delimiter'.startsWith(name)) v = eq !== -1 ? t.slice(eq + 1) : m + 1 < to ? operands[++m].text : null;
      else if (eq === -1 && XARGS_LONG_VALUE.some((l) => l.startsWith(t))) m++;
    } else {
      for (let c = 1; c < t.length; c++) {
        if (t[c] === 'd') {
          v = c < t.length - 1 ? t.slice(c + 1) : m + 1 < to ? operands[++m].text : null;
          break;
        }
        if (XARGS_SHORT_OPTIONAL.includes(t[c])) break;
        if (XARGS_SHORT_VALUE.includes(t[c])) {
          if (c === t.length - 1) m++;
          break;
        }
      }
    }
    if (v !== null && v !== '') d = printfEscapes(v, 'format').text.slice(0, 1) || null;
  }
  return d;
}

function upstreamOutput(prevSeg, s, ctx) {
  // A segment of redirects alone (`{ …; } 2>/dev/null |`) belongs to the group that closes before it.
  let q = ctx.closerSince[s];
  if (q === -1 && commandWords(ctx.bySeg.get(prevSeg) || []).length === 0) q = ctx.closerSince[prevSeg];
  if (q !== -1) {
    const range = ctx.compounds.groupByEnd.get(q);
    return range ? compoundOutput(range, ctx) : unseenStdin(ctx.sepAfter.get(q));
  }
  const first = commandWords(ctx.bySeg.get(prevSeg) || [])[0];
  if (first && CLOSING_WORDS.has(first.text)) {
    const range = ctx.compounds.blockByClose.get(prevSeg);
    return range ? compoundOutput(range, ctx) : unseenStdin(first.text);
  }
  return stageWrites(prevSeg, ctx, null);
}

// What stage `seg` writes (stageOutput), with what one that passes its stdin on, or a filter, does with its input:
// the input itself, or, for a filter whose input holds anything, an unseen source named by the filter. `compoundIn` is
// the stdin of a compound the stage is in, when there is one. Under each reading of its command (commandReadings) it is
// unseen where any is, and otherwise what the last writes.
function stageWrites(seg, ctx, compoundIn) {
  let written = NO_TEXTS;
  for (const cmd of commandReadings(stageWords(seg, ctx))) {
    written = commandWrites(cmd, seg, ctx, compoundIn);
    if (written.unseen !== null) return written;
  }
  return written;
}
function commandWrites(cmd, seg, ctx, compoundIn) {
  const out = stageOutput(cmd, seg, ctx);
  if (out !== PASSES_STDIN && out !== FILTER) return out || NO_TEXTS;
  const input = ownStdin(seg, ctx) || pipedStdin(seg, ctx) || compoundIn || ctx.ambient;
  if (out === PASSES_STDIN) return input || NO_TEXTS;
  if (input === null || (input.unseen === null && input.texts.length === 0)) return NO_TEXTS;
  return unseenStdin(cmd.base);
}

// precedingOp for every segment at once, so a run of empty segments (`{ { {`) is walked once, not once per segment:
// `prevWorded[s]` is the nearest earlier segment with words, `opSince[s]` the last non-grouping separator since it,
// and `closerSince[s]` the segment the last `}` or `)` since it ends, the outermost group closing there, or -1.
function pipeLinks(bySeg, sepAfter, maxSeg) {
  const prevWorded = [];
  const opSince = [];
  const closerSince = [];
  let lastWorded = -1;
  let op;
  let closer = -1;
  for (let s = 0; s <= maxSeg; s++) {
    prevWorded.push(lastWorded);
    opSince.push(op);
    closerSince.push(closer);
    const sep = sepAfter.get(s);
    const plainSep = sep !== undefined && !GROUPING_SEPS.has(sep) ? sep : undefined;
    const closes = sep === '}' || sep === ')';
    if ((bySeg.get(s) || []).some((t) => t.kind === 'word')) {
      lastWorded = s;
      op = plainSep;
      closer = closes ? s : -1;
    } else {
      // As precedingOp: a newline on a line with no words keeps the pipe before it.
      if (plainSep !== undefined && !(plainSep === '\n' && (op === '|' || op === '|&'))) op = plainSep;
      if (closes) closer = s;
    }
  }
  return { prevWorded, opSince, closerSince };
}

// Everything a group's, loop's or conditional's commands write, merged; one that passes its stdin on adds the
// compound's own.
function compoundOutput(range, ctx) {
  if (ctx.compoundOut.has(range)) return ctx.compoundOut.get(range);
  chargeScan(XARGS_WORD_WORK * (range.to - range.from + 1));
  const compoundIn = mergedStdin([ownStdin(range.redirectSeg, ctx), pipedStdin(range.from, ctx)]);
  const outs = [];
  const staged = [];
  for (let k = range.from; k <= range.to; k++) {
    if (commandWords(ctx.bySeg.get(k) || []).length === 0) continue;
    const out = stageWrites(k, ctx, compoundIn);
    outs.push(out);
    if (out.unseen === null && out.texts.length > 0) staged.push({ seg: k, texts: out.texts });
  }
  let result = mergedStdin(outs) || NO_TEXTS;
  if (result.unseen === null) {
    const joins = sequenceJoins(range, ctx, staged);
    if (joins !== null) result = { texts: gatherTexts([result.texts, joins.texts]), unseen: null, unjoined: joins.unjoined || result.unjoined };
  }
  ctx.compoundOut.set(range, result);
  return result;
}

// The replace strings a shell script under xargs is read with, from the
// options before the sub-command (xargsReplaceString, so a cluster holding one
// counts: `-0I{}`, `-tI{}`, `-rI{}`): as GNU xargs reads them, where a later
// `-L` or `-n` cancels one, and with nothing cancelling it (`-I{} -L1`).
// null among them is xargs appending its input.
function xargsReplaceStrs(operands, subIdx) {
  const gnu = xargsReplaceString(operands, 0, subIdx);
  const kept = xargsReplaceString(operands, 0, subIdx, false);
  return gnu === kept ? [gnu] : [gnu, kept];
}

// The words xargsReadWords cuts from the fed text of segment `s`, kept per
// segment and cut (delimiter, -I) and charged per cut, or null with no fed
// text: `find` can run many xargs in one segment. A word of xargs's own feed
// that judgeStdinWords has put into a shell's script already (ownFeedWords)
// is marked `judged` and not put in again; a whole line under -I, a word cut
// at a -d delimiter and every word a bare `cat` or `tee` passes on are.
const xargsFedWordsBySegMap = new WeakMap();
function xargsFedWords(operands, s, bySeg, sepAfter, runs) {
  const fed = xargsFedText(s, bySeg, sepAfter);
  if (fed === null) return null;
  const { text } = fed;
  let bySegCuts = xargsFedWordsBySegMap.get(bySeg);
  if (!bySegCuts) xargsFedWordsBySegMap.set(bySeg, (bySegCuts = new Map()));
  const to = runs === -1 ? operands.length : runs;
  const key = JSON.stringify([s, xargsDelimiterOption(operands, to), xargsReplaceString(operands, 0, to) !== null]);
  if (!bySegCuts.has(key)) {
    chargeReader(text.length * PRINTED_WORD_COST);
    const words = xargsReadWords(text, operands, runs);
    if (fed.own) markJudgedWords(words, s, bySeg);
    bySegCuts.set(key, words);
  }
  return bySegCuts.get(key);
}

// Marks each of `words` that ownFeedWords also cut from segment `s`'s own feed.
function markJudgedWords(words, s, bySeg) {
  const { hereWords, bodyWords } = ownFeedWords(s, bySeg);
  const judged = new Set(hereWords.concat(bodyWords).map((w) => w.text));
  for (const w of words) if (judged.has(w.text)) w.judged = true;
}

// #6408 Major 1: a compound writes its commands' outputs one after another, so a name may span them (`{ printf %s
// .e; printf %s nv; }` writes `.env`). The texts its stages may write in order, each echo ending its line, joined with
// nothing and with a newline, one text per choice of each stage's texts; a stage that pipes on, or redirects its
// output to a known other place, writes none of it. `unjoined` names why the join may miss what is written: a stage
// that may be skipped (`&&`, `||`, a conditional or a loop word from the range's start), a loop or an `exec` at all,
// a `&`, a redirect that may still reach the pipe, a group whose redirect or pipe may take its output, or more choices
// than MAX_JOINED_TEXTS. The flat texts stay; scanXargsPipe treats `unjoined` as unseen only after them.
const MAX_JOINED_TEXTS = 64;
const STDOUT_REDIRECT_RE = /^(?:1?>[>|]?|&>>?|1?>&.*)$/;
const MAY_SKIP_WORDS = new Set([...OPENING_WORDS, ...CLOSING_WORDS, 'then', 'else', 'elif', 'do']);
const LOOP_WORDS = new Set(['for', 'while', 'until', 'select', 'do', 'done']);
function sequenceJoins(range, ctx, staged) {
  if (staged.length === 0) return null;
  // However many stages write (second security review): a loop may write one stage's text more than once
  // (`for i in 1 2; do printf 'nv\n.e'; done`), and an `exec` may move stdout for the stages after it.
  for (let k = range.from; k <= range.to; k++) {
    const words = commandWords(ctx.bySeg.get(k) || []);
    if (execReach(words) !== null) return { texts: [], unjoined: 'exec' };
    for (const w of words) {
      if (LOOP_WORDS.has(w.text)) return { texts: [], unjoined: w.text };
      if (!SEGMENT_LEADING_RESERVED.has(w.text)) break;
    }
  }
  if (staged.length < 2) return null;
  const pieces = [];
  for (const piece of staged) {
    const sep = ctx.sepAfter.get(piece.seg);
    if (sep === '|' || sep === '|&') continue;
    const goes = stdoutGoes(ctx.bySeg.get(piece.seg) || []);
    if (goes === 'unsure') return { texts: [], unjoined: '>' };
    if (goes === null) pieces.push(piece);
  }
  if (pieces.length < 2) return null;
  const first = pieces[0].seg;
  const last = pieces[pieces.length - 1].seg;
  // From the range's start, so a skip that heads the first piece (`then printf …`, `false && printf …`) counts, and
  // through its end for `&`, which leaves the order of the outputs unknown.
  for (let k = range.from; k <= range.to; k++) {
    const sep = ctx.sepAfter.get(k);
    if (sep === '&') return { texts: [], unjoined: sep };
    if (k > last) continue;
    if (k < last && (sep === '&&' || sep === '||')) return { texts: [], unjoined: sep };
    for (const w of commandWords(ctx.bySeg.get(k) || [])) {
      if (MAY_SKIP_WORDS.has(w.text)) return { texts: [], unjoined: w.text };
      if (!SEGMENT_LEADING_RESERVED.has(w.text)) break;
    }
  }
  const inner = ctx.compounds.ranges.find((r) => r !== range && !r.exec && r.from >= range.from && r.to <= range.to
    && ((r.from > first && r.from <= last) || (r.to >= first && r.to < last)));
  if (inner) return { texts: [], unjoined: ctx.sepAfter.get(inner.to) || '{ }' };
  const choices = pieces.map(({ seg, texts }) => {
    const ends = echoEndsLine(stageCommandWords(seg, ctx));
    // A Set, as before #7979: a choice is a text, and equal texts are one choice.
    return [...new Set(gatherTexts([texts]))].map((text) => (ends ? `${text}\n` : text));
  });
  let count = 1;
  for (const c of choices) {
    count *= c.length;
    if (count > MAX_JOINED_TEXTS) return { texts: [], unjoined: stageCommandWords(first, ctx).base };
  }
  // Charged before any text is built: every choice is joined twice.
  chargeScan(2 * count * choices.reduce((n, c) => n + Math.max(...c.map((text) => text.length)) + 1, 0));
  const bare = joinChoices(choices, '');
  const lined = joinChoices(choices, '\n');
  return { texts: bare.flatMap((text, k) => [text, lined[k]]), unjoined: null };
}

// One string for every choice of one text from each of `choices`, joined by `sep`, the first one's choice changing
// last. A run of pieces with one choice is joined one time and added as one piece, so the strings are made as the
// pieces come, with no copy of a list of pieces for each choice. A caller charges the characters before the call.
function joinChoices(choices, sep) {
  let made = [''];
  let started = false;
  let run = [];
  const add = (texts) => {
    made = made.flatMap((head) => texts.map((text) => (started ? `${head}${sep}${text}` : text)));
    started = true;
    helperSteps += made.length;
  };
  const addRun = () => {
    if (run.length === 0) return;
    helperSteps += run.length;
    add([run.join(sep)]);
    run = [];
  };
  for (const c of choices) {
    if (c.length === 1) {
      run.push(c[0]);
      continue;
    }
    addRun();
    add(c);
  }
  addRun();
  return made;
}

// Where a stage's stdout redirects send it: null for none, 'away' when every one goes to a known other place, 'unsure'
// when one may still reach the pipe. Only a plain file path, exactly /dev/null, and `>&-` are away: a descriptor
// (`>&2`, `>&3`) may lead back through a group's `2>&1`, a `|&` or an `exec 3>&1`, and any other /dev or /proc path
// (`/dev/./stdout`, `//dev/stderr`), a glob or an expansion may be stdout (second security review of #6408).
function stdoutGoes(segTokens) {
  let away = null;
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    if (t.kind !== 'op' || t.read || !STDOUT_REDIRECT_RE.test(t.text)) continue;
    const dup = /^1?>&(.*)$/.exec(t.text);
    if (dup && dup[1] !== '') {
      if (dup[1] !== '-') return 'unsure';
      away = 'away';
      continue;
    }
    const target = segTokens[k + 1] && segTokens[k + 1].kind === 'word' ? segTokens[k + 1] : null;
    if (target === null || expands(target) || /^\d+$|[*?[]/.test(target.text)) return 'unsure';
    if (target.text !== '/dev/null' && target.text.split('/').some((p) => p === 'dev' || p === 'proc')) return 'unsure';
    away = 'away';
  }
  return away;
}

// Whether `cmd` is an echo that ends its output with a newline: no `-n` among its flags and no `\c` in its operands.
function echoEndsLine(cmd) {
  if (cmd.base !== 'echo') return false;
  let k = 0;
  while (k < cmd.operands.length && /^-[neE]+$/.test(cmd.operands[k].text)) k++;
  return !cmd.operands.slice(0, k).some((w) => w.text.includes('n')) && !cmd.operands.some((w) => w.text.includes('\\c'));
}

// What segment `seg`'s command writes, as far as the guard knows: an echo or printf as printedText renders it
// (unseen when an operand holds an expansion, unrendered when it cannot render it); unseen for a script, a function
// the command defines or a `find` with an action, whose output may be text the command holds; a `cat` or `tee` given
// only here-strings or heredocs their texts, PASSES_STDIN for one that passes its stdin on, null for a `cat` of a
// file (not covered); FILTER for any other command, whose output may be its input transformed. Reserved words and
// `builtin` in front are looked past (`builtin printf …`).
const FILTER = { texts: [], unseen: null, filter: true };
const SCRIPT_RUNNERS = new Set(['eval', 'source', '.', 'watch', ...SHELL_INTERPRETERS]);
const STDIN_PATHS = new Set(['-', '/dev/stdin', '/dev/fd/0', '/proc/self/fd/0']);
function stageWords(seg, ctx) {
  const words = commandWords(ctx.bySeg.get(seg) || []);
  let k = 0;
  while (k < words.length && (SEGMENT_LEADING_RESERVED.has(words[k].text) || words[k].text === 'builtin')) k++;
  return words.slice(k);
}
function stageCommandWords(seg, ctx) {
  return resolveCommand(stageWords(seg, ctx)) || { base: '', operands: [] };
}
function stageOutput(cmd, seg, ctx) {
  const segTokens = ctx.bySeg.get(seg) || [];
  if (cmd.base === '') return null;
  if (SCRIPT_RUNNERS.has(cmd.base) || ctx.functions.has(cmd.base)
    || (cmd.word && ctx.functions.has(writtenName(cmd.word)))
    || (cmd.base === 'find' && cmd.operands.some((w) => FIND_ACTIONS.has(w.text)))) return unseenStdin(cmd.base);
  if (cmd.base === 'echo' || cmd.base === 'printf') {
    const expanded = cmd.operands.find(expands);
    if (expanded) return unseenStdin(expandedText(expanded));
    const printed = printedText(cmd);
    return printed === null ? unseenStdin(cmd.operands.map((w) => w.text).join(' '), 'xargs-stdin-unrendered') : { texts: printed, unseen: null };
  }
  // A process substitution it reads, as an operand or a redirect, writes what the guard does not render.
  if (segTokens.some((t) => t.kind === 'word' && t.procsub !== undefined)) return unseenStdin('<( )');
  if (cmd.base !== 'cat' && cmd.base !== 'tee') return FILTER;
  if (stdinRedirect(segTokens) !== null) return null;
  const named = cmd.operands.filter((w) => !w.text.startsWith('-') || w.text === '-');
  if (cmd.base === 'cat' && named.length > 0 && !named.some((w) => STDIN_PATHS.has(w.text))) return null;
  return segmentFeeds(seg, ctx.bySeg) || PASSES_STDIN;
}

// Where an `exec` in segment `words` sends the redirects on it: 'after' when it is the command, past reserved words,
// `builtin`, `command` and assignments (`builtin exec <<< x`, `X=1 exec < list`); 'all' when the word `exec` is
// elsewhere in the segment, which is not certain; else null.
function execReach(words) {
  let k = 0;
  while (k < words.length && (SEGMENT_LEADING_RESERVED.has(words[k].text) || words[k].text === 'builtin' || words[k].text === 'command'
    || ASSIGNMENT_RE.test(words[k].text))) k++;
  if (k < words.length && lastSegment(words[k].text) === 'exec') return 'after';
  return words.some((w) => lastSegment(w.text) === 'exec') ? 'all' : null;
}

// The groups, loops, conditionals and `exec`s of a scan: `ranges` of { from, to, redirectSeg, exec }, the segments
// each reaches and the one that carries its redirect; `groupByEnd` and `blockByClose` find a group or block by the
// segment its closer ends or is; `unsure` when the matching is not certain (a `case`, whose patterns end in `)`, a
// closer with no opener, an opener left open).
function compoundRanges(tokens, maxSeg, heads) {
  const ranges = [];
  const groupByEnd = new Map();
  const blockByClose = new Map();
  let unsure = heads.some((head) => head !== null && (head.reserved.includes('case') || (head.cmd !== null && head.cmd.base === 'case')));
  const groups = [];
  for (const t of tokens) {
    if (t.kind !== 'sep') continue;
    if (t.text === '{' || t.text === '(') {
      groups.push(t.seg + 1);
    } else if (t.text === '}' || t.text === ')') {
      if (groups.length === 0) {
        unsure = true;
        ranges.push({ from: -1, to: -1, redirectSeg: t.seg + 1, exec: false });
        continue;
      }
      const range = { from: groups.pop(), to: t.seg, redirectSeg: t.seg + 1, exec: false };
      ranges.push(range);
      groupByEnd.set(t.seg, range);
    }
  }
  const blocks = [];
  for (let s = 0; s <= maxSeg; s++) {
    if (heads[s] === null) continue;
    const first = heads[s].words[0];
    if (OPENING_WORDS.has(first.text)) {
      blocks.push(s);
    } else if (CLOSING_WORDS.has(first.text)) {
      if (blocks.length === 0) unsure = true;
      const range = { from: blocks.length > 0 ? blocks.pop() : -1, to: s - 1, redirectSeg: s, exec: false };
      ranges.push(range);
      if (range.from !== -1) blockByClose.set(s, range);
    } else {
      const reach = execReach(heads[s].words);
      if (reach === 'after') ranges.push({ from: s + 1, to: maxSeg, redirectSeg: s, exec: true });
      else if (reach === 'all') ranges.push({ from: 0, to: maxSeg, redirectSeg: s, exec: true });
    }
  }
  return { ranges, groupByEnd, blockByClose, unsure: unsure || groups.length > 0 || blocks.length > 0 };
}

// The stdin each segment gets from beyond its own redirects and pipe (#6282): a redirect on a `{ }` or `( )` group,
// or a pipe into it, reaches the segments inside it; one on, or into, a loop or conditional the segments since its
// opening word; one on `exec` the segments after it. Innermost first; `next` skips the segments already reached, so
// nested groups cost one pass, not one per group. Where that matching is unsure, where two reaches overlap, and in a
// command that defines a function or re-reads text, whose bodies run with every call's stdin (`f() { xargs cat; };
// printf .env | f`), every segment gets all of those stdins together instead, the first unseen one winning.
function groupStdins(ctx, tokens, heads, rereads, rereadText) {
  const { maxSeg } = ctx;
  const reach = new Map();
  let next = null; // built at the first stdin spread
  const unreached = (k) => {
    while (next[k] !== k) {
      next[k] = next[next[k]];
      k = next[k];
    }
    return k;
  };
  const spread = (from, to, stdin) => {
    if (stdin === null) return;
    if (next === null) next = Array.from({ length: maxSeg + 2 }, (_, k) => k);
    for (let k = unreached(from); k <= to; k = unreached(k)) {
      reach.set(k, stdin);
      next[k] = k + 1;
    }
  };
  // An `exec` that an eval, source or `.` runs may redirect any of them (`eval 'exec <<< .env'; xargs cat`).
  if (rereads && /(?<![\w./-])exec(?![\w./-])/.test(rereadText.replace(/["'\\]/g, ''))) {
    spread(0, maxSeg, unseenStdin('exec'));
    return reach;
  }
  if (definesFunction(tokens) || rereads) {
    spread(0, maxSeg, mergedStdin(Array.from({ length: maxSeg + 1 }, (_, s) => ownStdin(s, ctx) || pipedStdin(s, ctx))));
    return reach;
  }
  const { ranges, unsure } = ctx.compounds;
  // Only a range that carries a stdin reaches anything: spread and overlapping skip the others.
  const carried = [];
  for (const r of ranges) {
    const stdin = mergedStdin([ownStdin(r.redirectSeg, ctx), r.exec || r.from === -1 ? null : pipedStdin(r.from, ctx)]);
    if (stdin !== null) carried.push({ ...r, stdin });
  }
  if (unsure || overlapping(carried)) {
    spread(0, maxSeg, mergedStdin(carried.map((r) => r.stdin)));
    return reach;
  }
  for (const r of carried) spread(r.from, r.to, r.stdin);
  return reach;
}

// Whether two of the ranges that carry a stdin reach a segment in common, so which one it gets would hang on the
// order they are spread in (`{ exec < list; xargs cat; } <<< a`).
function overlapping(ranges) {
  const given = ranges.filter((r) => r.stdin !== null && r.from <= r.to).sort((x, y) => x.from - y.from);
  for (let k = 1; k < given.length; k++) if (given[k].from <= given[k - 1].to) return true;
  return false;
}

// Several stdins as one, failing closed: the first one the guard cannot read, else all their texts, and the first
// `unjoined` among them (sequenceJoins); null for none. A single one is returned as it is, not copied: each body a
// scan reaches merges what it inherits, and a copy there is quadratic in the bodies (38,000 `$(cat <<X)` spans).
function mergedStdin(stdins) {
  const given = stdins.filter((stdin) => stdin !== null);
  if (given.length === 0) return null;
  if (given.length === 1) return given[0];
  return given.find((stdin) => stdin.unseen !== null) || {
    texts: gatherTexts(given.map((stdin) => stdin.texts)), unseen: null, unjoined: (given.find((stdin) => stdin.unjoined) || {}).unjoined,
  };
}

// What an echo or printf writes, for xargs to read (#6282), as a list of the texts it may be. echo prints its
// operands after its `-neE` flags, as written and with its escapes read (echoEscaped): zsh, dash and bash's xpg_echo
// read them without -e, so both count unless -e is given. printf prints its format filled with its operands (`%s`,
// again while operands remain; `%%`) and `\n`, `\t`, `\\` and a lone `\0` read; null for anything else, which it does
// not render: another escape (`\x2e`, `\056`), another conversion (`%b`, `%d`) or an option (`-v`).
function printedText(cmd) {
  let words = cmd.operands.map((w) => w.text);
  if (cmd.base === 'echo') {
    let start = 0;
    let escapes = false;
    for (; start < words.length && /^-[neE]+$/.test(words[start]); start++) {
      const flags = words[start];
      if (flags.includes('e') || flags.includes('E')) escapes = flags.lastIndexOf('e') > flags.lastIndexOf('E');
    }
    const text = words.slice(start).join(' ');
    return escapes ? [echoEscaped(text)] : [text, echoEscaped(text)];
  }
  if (words[0] === '--') words = words.slice(1);
  const [format = '', ...args] = words;
  if (format.startsWith('-')) return null;
  let rendered = true;
  let next = 0;
  const fill = () => format.replace(/\\(0[0-7]*|[\s\S]?)|%([\s\S]?)/g, (m, esc, conv) => {
    if (esc !== undefined) {
      if (esc === 'n' || esc === 't') return '\n';
      if (esc === '0') return '\0';
      if (esc === '\\') return '\\';
    } else if (conv === '%') {
      return '%';
    } else if (conv === 's') {
      return next < args.length ? args[next++] : '';
    }
    rendered = false;
    return '';
  });
  // Each pass reads the whole format, and printf repeats it while operands remain: charged per pass.
  chargeScan(format.length + 1);
  let out = fill();
  while (rendered && next > 0 && next < args.length) {
    chargeScan(format.length + 1);
    out += fill();
  }
  return rendered ? [out] : null;
}

// The texts `command` becomes when each `$( )` or backtick span that prints only echo and printf text is replaced by
// that text, under echo's escapes read as `variant` says (printedText). There are two fills. The first follows the
// quotes, comments and heredocs of the command, and is `command` itself when it replaces no span. The second knows
// nothing outside a span (fillAlone), and is listed only when it gives another text.
function fillPrintedSpans(command, variant) {
  // Two tests, not one pattern: a pattern from each `$(` onward would be quadratic.
  // A continued line may stand between a `$` and its `(`.
  const joined = command.replace(/\\\n/g, '');
  if (!joined.includes('$(') && !joined.includes('`')) return [command];
  chargeReader(command.length);
  if (!PRINTER_NAME_RE.test(command.replace(SPELLING_RE, ''))) return [command];
  // What each span body prints, so that the two fills read a body one time.
  const spans = new Map();
  const walk = newWalk(command, variant, spans);
  const first = fillText(walk, 0, false);
  const alone = fillAlone(joined, variant, spans, 0);
  return alone === null || alone === first || alone === command ? [first] : [first, alone];
}
const PRINTER_NAME_RE = /echo|printf/i;
// Continued lines and quoting, which spell a name apart.
const SPELLING_RE = /\\\n|["'\\]/g;

// One walk fills a text: `edits` replace its spans.
const newWalk = (text, variant, spans) => ({ text, variant, spans, edits: [], unended: new Set(), pairs: new Map(), marks: null });

function fillText(walk, level, inHeredoc) {
  walkCommands(walk, 0, level, false, inHeredoc);
  return walk.edits.length === 0 ? walk.text : applyEdits(walk.text, walk.edits, 0, walk.text.length);
}

// The second fill: `text` with each span replaced that a scan from its own `$(` or backtick closes, inner spans
// first, or null when it replaces none. Nothing before an opener is read, so no quote, comment or heredoc there can
// hide a span; an opener with no close is stepped over. The printed text is written as for an unquoted word, or, where
// the span is the value of an assignment (assignsAt), as for that value.
function fillAlone(text, variant, spans, level) {
  if (level > MAX_NESTING_DEPTH) throw SCAN_BUDGET_SPENT;
  const { list, tick } = spanCloses(text);
  // From the last opener to the first, so the spans inside a span are done before it. The last edit starts first.
  const edits = [];
  const assigned = new Map();
  for (let i = text.length - 2; i >= 0; i--) {
    const backtick = text[i] === '`';
    if (!backtick && (text[i] !== '$' || text[i + 1] !== '(')) continue;
    // After an odd number of backslashes it is text.
    let escapes = 0;
    while (text[i - 1 - escapes] === '\\') escapes++;
    chargeReader(escapes);
    if (escapes % 2 === 1) continue;
    const open = i + (backtick ? 1 : 2);
    const close = backtick ? tick[open] : list[open];
    if (close < 0) continue;
    let inside = edits.length;
    while (inside > 0 && edits[inside - 1].from <= close) inside--;
    // A span that ends inside a span already written is none.
    if (inside < edits.length && edits[inside].to > close + 1) continue;
    chargeReader(close - open + 1);
    const raw = text.slice(open, close);
    const body = backtick ? raw.replace(/\\([`\\$])/g, '$1') : raw;
    const inner = body === raw
      ? applyEdits(text, edits.slice(inside).reverse(), open, close)
      : fillAlone(body, variant, spans, level + 1) ?? body;
    // The text between the backtick that ends one span and the one that starts the next starts no command.
    if (backtick && /^[ \t]*[\n;&|)]/.test(inner)) continue;
    // zsh reads `$({…})` as a group.
    const trimmed = inner.trim();
    const grouped = trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1) : inner;
    const context = inAssignedWord(text, i, assigned) ? 'word' : 'bare';
    const written = spanWritten(grouped, variant, context, spans) ?? (body === raw || inner === body ? null : `$(${inner})`);
    if (written === null) continue;
    edits.length = inside;
    edits.push({ from: i, to: close + 1, text: written });
  }
  return edits.length === 0 ? null : applyEdits(text, edits.reverse(), 0, text.length);
}

// Whether the span at `i` is part of the value of an assignment: `NAME=` stands before it in its word, directly or with
// quoted text and expansions between. Nothing before the name is read: the first fill follows the quotes and knows an
// argument from an assignment, and a script in quotes gets a first fill of its own when the guard reads that script.
// The walk back stays within WORD_HEAD characters. `known` keeps, for each place it passed in one fill, where the value
// of the assignment starts, -1 where none does, or `-2 - at` where the walk, or a search for a pair, stopped at the
// limit: a span before this one reaches further, and goes on from `at`. So the spans of one long word do not each walk
// it again. The read forward from the start of the value is made for each span.
function inAssignedWord(text, i, known) {
  const limit = Math.max(0, i - WORD_HEAD);
  const passed = [];
  let from = -1;
  // The first place from which a search for a pair ran into the limit.
  const cut = { at: -1 };
  let at = i;
  while (at > limit && !' \t\n;&|<>('.includes(text[at - 1])) {
    const answer = known.get(at);
    if (answer !== undefined && answer < -1) {
      // Kept again below, so that a later jump goes straight on.
      passed.push(at);
      at = -2 - answer;
      continue;
    }
    if (answer !== undefined) {
      from = answer;
      break;
    }
    passed.push(at);
    if (assignsAt(text, at)) {
      from = at;
      break;
    }
    at = pieceStart(text, at, limit, cut);
  }
  chargeReader(passed.length);
  // Past the place where the walk was cut, another limit can read the word another way, so nothing is kept there.
  const resume = limit === 0 ? -1 : cut.at >= 0 ? cut.at : from < 0 && at <= limit ? at : -1;
  for (const place of passed) {
    if (resume < 0) known.set(place, from);
    else if (place > resume) known.set(place, -2 - resume);
  }
  return from >= 0 && oneWord(text, from, i);
}

// Whether `from` to `to` reads forward as one word: no blank or operator outside quotes and brackets, and no quote left
// open. The walk back pairs quotes from their end, so it can pass the space between two quoted words.
function oneWord(text, from, to) {
  let quote = '';
  let depth = 0;
  let p = from;
  for (; p < to; p++) {
    const ch = text[p];
    if (ch === '\\' && quote !== "'") {
      p++;
    } else if (quote !== '') {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if ('([{'.includes(ch)) {
      depth++;
    } else if (')]}'.includes(ch)) {
      depth--;
    } else if (depth === 0 && ' \t\n;&|<>'.includes(ch)) {
      break;
    }
  }
  chargeReader(p - from);
  return p >= to && quote === '' && depth === 0;
}

// Where the piece of a word that ends at `at` starts: quoted text and a `$(…)`, `$((…))`, `$[…]` or `${…}` are one
// piece, any other character is one. -1 where a `)` closes no expansion, so that no word goes on before it. A search
// that runs into `limit` notes its `at` in `cut`.
function pieceStart(text, at, limit, cut) {
  const ch = text[at - 1];
  if (ch === '"' || ch === "'" || ch === '`') {
    let p = at - 2;
    while (p >= limit && text[p] !== ch && text[p] !== '\n') p--;
    chargeReader(at - p);
    if (p < limit && cut.at < 0) cut.at = at;
    return p >= limit && text[p] === ch ? p : at - 1;
  }
  if (ch !== ')' && ch !== ']' && ch !== '}') return at - 1;
  const open = { ')': '(', ']': '[', '}': '{' }[ch];
  let depth = 0;
  let p = at - 1;
  for (; p >= limit; p--) {
    if (text[p] === ch) depth++;
    else if (text[p] === open && --depth === 0) break;
  }
  chargeReader(at - p);
  if (p < limit && cut.at < 0) cut.at = at;
  if (p >= limit && text[p - 1] === '$') return p - 1;
  return ch === ')' ? -1 : at - 1;
}

// Whether `NAME=`, `NAME+=`, `NAME[…]=` or `NAME[…]+=` ends at `i`, the name at a word start.
const WORD_STARTS = ' \t\n;&|()<>`\'"';
function assignsAt(text, i) {
  if (text[i - 1] !== '=') return false;
  let from = text[i - 2] === '+' ? i - 2 : i - 1;
  if (text[from - 1] === ']') {
    from--;
    while (from > 0 && !'[]\n'.includes(text[from - 1])) from--;
    if (text[from - 1] !== '[') return false;
    from--;
  }
  const end = from;
  while (from > 0 && /\w/.test(text[from - 1])) from--;
  chargeReader(i - from);
  return from < end && !/\d/.test(text[from]) && (from === 0 || WORD_STARTS.includes(text[from - 1]));
}

// For each index: in `list`, the `)` that closes a command list read from there, and in `tick`, the backtick that ends
// a backtick span read from there; -1 for none. One pass from the end, so the work is linear however the openers
// nest, repeat or stay open: each answer is made from the answers after it.
function spanCloses(text) {
  const n = text.length;
  chargeReader(n);
  const list = new Int32Array(n + 3).fill(-1);
  const tick = new Int32Array(n + 3).fill(-1);
  // The same for a text in double quotes (its closing `"`) and in `$'…'` (its closing quote).
  const dq = new Int32Array(n + 3).fill(-1);
  const ansi = new Int32Array(n + 3).fill(-1);
  let single = -1;
  let newline = -1;
  // Where the list goes on after what closes at `at`.
  const past = (at) => (at < 0 ? -1 : list[at + 1]);
  for (let p = n - 1; p >= 0; p--) {
    const ch = text[p];
    const next = text[p + 1];
    const span = ch === '$' && next === '(';
    tick[p] = ch === '\\' ? tick[p + 2] : ch === '`' ? p : tick[p + 1];
    ansi[p] = ch === '\\' ? ansi[p + 2] : ch === "'" ? p : ansi[p + 1];
    if (ch === '"') dq[p] = p;
    else if (ch === '\\') dq[p] = dq[p + 2];
    else if (span) dq[p] = list[p + 2] < 0 ? -1 : dq[list[p + 2] + 1];
    else if (ch === '`') dq[p] = tick[p + 1] < 0 ? -1 : dq[tick[p + 1] + 1];
    else dq[p] = dq[p + 1];
    if (ch === ')') list[p] = p;
    else if (ch === '\\') list[p] = list[p + 2];
    else if (ch === "'") list[p] = past(single);
    else if (ch === '"') list[p] = past(dq[p + 1]);
    else if (ch === '`') list[p] = past(tick[p + 1]);
    else if (span) list[p] = past(list[p + 2]);
    else if (ch === '$' && next === "'") list[p] = past(ansi[p + 2]);
    else if (ch === '$' && next === '$') list[p] = list[p + 2];
    else if (ch === '(') list[p] = past(list[p + 1]);
    else if (ch === '#' && (p === 0 || ' \t\n;&|()'.includes(text[p - 1]))) list[p] = newline < 0 ? -1 : list[newline];
    else list[p] = list[p + 1];
    if (ch === "'") single = p;
    else if (ch === '\n') newline = p;
  }
  return { list, tick };
}

function applyEdits(text, edits, from, to) {
  let out = '';
  let at = from;
  for (const edit of edits) {
    out += text.slice(at, edit.from) + edit.text;
    at = edit.to;
  }
  return out + text.slice(at, to);
}

// The start of a word as far as its context needs it, so that a long word is not read at each of its spans.
const WORD_HEAD = 200;
const newSimpleCommand = () => ({ named: false, declares: false, redirect: false, defines: false, coproc: false, noReserved: false });
// `for` is one for `for ((…)) {`, where a command starts after the `{`.
const COMMAND_PREFIX_WORDS = new Set(['do', 'while', 'until', 'for', 'time', '-p', 'coproc', 'command', 'builtin']);
// After these the shell reads a plain word, not a reserved one.
const NO_RESERVED_AFTER = new Set(['for', 'command', 'builtin']);

// Whether `{` or `(` is the next text after `from`, past blanks.
function groupFollows(text, from) {
  let at = from;
  while (text[at] === ' ' || text[at] === '\t') at++;
  return text[at] === '{' || text[at] === '(';
}

// Whether the `(` at `i` stands where a pattern of a `case` starts: after `in`, `;;`, `;&` or `;;&`.
function startsPattern(text, i) {
  let at = i - 1;
  while (at >= 0 && ' \t\n'.includes(text[at])) at--;
  if ((text[at] === ';' || text[at] === '&') && text[at - 1] === ';') return true;
  return text.startsWith('in', at - 1) && ' \t\n'.includes(text[at - 2]);
}

// Whether the `)` at `i` closes an empty `()`, as after the name of a function; `<()` and `>()` are none.
function emptyParentheses(text, i) {
  let open = i - 1;
  while (text[open] === ' ' || text[open] === '\t') open--;
  return text[open] === '(' && text[open - 1] !== '<' && text[open - 1] !== '>';
}
// A tag may follow or hold a continued line, and `$(x)` or a backtick pair in it is its own text.
const HEREDOC_OPEN_RE = /<<(-?)(?:[ \t]|\\\n)*((?:\$?'[^'\n]*'|\$?"[^"\n]*"|\\[\s\S]|\$\([^()\n]*\)|`[^`\n]*`|[^\s;&|<>()'"\\])+)/y;
// Quotes in such a `${…}` quote even when the expansion stands in double quotes.
const PATTERN_EXPANSION_RE = /^\$\{[#!]?(?:\w+|[@*?$!-])(?:\[[^\]\n]*\])?[#%/^,]/;

// The commands of `walk.text` from `from`: each `$( )` and backtick span gets its edit, inner spans first. With
// `closes`, returns the index of the `)` that ends the list; else the length of the text. Nothing is filled inside
// single quotes, in a comment or in the body of a heredoc with a quoted tag; `inHeredoc` reads an unquoted body.
function walkCommands(walk, from, level, closes, inHeredoc) {
  const { text } = walk;
  if (level > MAX_NESTING_DEPTH) throw SCAN_BUDGET_SPENT;
  let cmd = newSimpleCommand();
  let word = null;
  let quoted = false;
  let arithmeticTo = 0;
  // For each open `case`, how many subshells were open at its word.
  const cases = [];
  let read = from;
  // The open `${…}` that stand in double quotes.
  let quotedBraces = 0;
  const subshells = [];
  const braces = [];
  const heredocs = [];
  const endWord = (i) => {
    if (word === null) return;
    const spelled = text.slice(word.from, Math.min(i, word.from + WORD_HEAD));
    const head = spelled.replace(SPELLING_RE, '');
    chargeReader(spelled.length + 1);
    // A `{` or `!` before the command name is no word of it, nor is a word that runs the next one as written, the name
    // that `function` defines, the name of `coproc NAME {`, or a word of arithmetic.
    if (!word.redirect && !word.arithmetic && !cmd.named) {
      if (cmd.defines) {
        cmd.defines = false;
      } else if (head === 'function') {
        cmd.defines = true;
      } else if (head === '{' || head === '!' || SHELL_KEYWORDS.has(head) || COMMAND_PREFIX_WORDS.has(head)
        || ASSIGNMENT_PREFIX_RE.test(head)) {
        // `-p` leaves what the word before it decided: `time -p` or `command -p`.
        if (head !== '-p') cmd.noReserved = NO_RESERVED_AFTER.has(head) || ASSIGNMENT_PREFIX_RE.test(head);
        cmd.coproc = head === 'coproc';
      } else if (cmd.coproc && groupFollows(text, i)) {
        cmd.coproc = false;
      } else {
        cmd.named = true;
        cmd.declares = DECLARATION_BUILTINS.has(head);
        // `case` and `esac` count where the shell reads a reserved word: where the command starts, with no
        // assignment or redirect before it, and no quote or backslash in the word.
        const reserved = !cmd.noReserved && !/["'\\]/.test(spelled.replace(/\\\n/g, ''));
        if (reserved && head === 'case') cases.push(subshells.length);
        else if (reserved && head === 'esac') cases.pop();
      }
    }
    word = null;
  };
  let i = from;
  for (; i < text.length; i++) {
    if (i >= read) {
      chargeReader(i + 1 - read);
      read = i + 1;
    }
    const ch = text[i];
    const plain = !inHeredoc && !quoted && braces.length === 0;
    // `((…))` where a command starts stands alone, so it ends the word before it.
    if (plain && ch === '(' && text[i + 1] === '(' && i >= arithmeticTo) {
      const close = arithmeticClose(walk, i);
      if (close > 0) {
        endWord(i);
        arithmeticTo = close;
      }
    }
    // While the walk is in arithmetic, blanks, newlines and operators end no word and no command, and its parentheses
    // open no subshell: it is part of its word. A heredoc body that waits is still read at a newline.
    const inArithmetic = arithmeticTo > 0 && i <= arithmeticTo;
    if (plain && inArithmetic && ch === '\n' && heredocs.length > 0) {
      i = readBodies(walk, i + 1, heredocs, level) - 1;
      continue;
    }
    if (plain && !inArithmetic) {
      if (ch === ' ' || ch === '\t') {
        endWord(i);
        continue;
      }
      if (ch === '\\' && text[i + 1] === '\n') {
        i++;
        continue;
      }
      if (ch === '#' && word === null) {
        const newline = text.indexOf('\n', i);
        i = newline === -1 ? text.length : newline - 1;
        continue;
      }
      if (ch === '<' || ch === '>') {
        if (word !== null && /^\d+$/.test(text.slice(word.from, Math.min(i, word.from + WORD_HEAD)))) word = null;
        endWord(i);
        cmd.noReserved = true;
        if (ch === '<' && text[i + 1] === '<') {
          HEREDOC_OPEN_RE.lastIndex = i;
          const open = text[i + 2] === '<' ? null : HEREDOC_OPEN_RE.exec(text);
          if (open !== null) {
            const tag = open[2].replace(/\\\n/g, '').replace(/\$(?=['"])/g, '');
            heredocs.push({ strip: open[1] === '-', tag: tag.replace(/['"\\]/g, ''), literal: /['"\\]/.test(tag) });
            i += open[0].length - 1;
            continue;
          }
          i += text[i + 2] === '<' ? 2 : 1;
        }
        cmd.redirect = true;
        continue;
      }
      // `2>&1`, `&>` and `>|` redirect; they end no command.
      if ((ch === '&' && (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>')) || (ch === '|' && text[i - 1] === '>')) continue;
      if (';&|\n()'.includes(ch)) {
        endWord(i);
        // A `)` ends the pattern of a `case` when no subshell of this arm is open.
        const endsPattern = ch === ')' && cases.length > 0 && subshells.length === cases[cases.length - 1];
        if (ch === '(') {
          // The `(` that may start a pattern opens no subshell.
          if (cases.length > 0 && startsPattern(text, i)) continue;
          // A process substitution is the whole target of a redirect before it.
          if (text[i - 1] === '<' || text[i - 1] === '>') cmd.redirect = false;
          subshells.push(cmd);
          cmd = newSimpleCommand();
        } else if (ch === ')' && !endsPattern && subshells.length > 0) {
          const outer = subshells.pop();
          cmd = emptyParentheses(text, i) ? newSimpleCommand() : outer;
        } else if (ch === ')' && !endsPattern && closes) {
          return i;
        } else {
          cmd = newSimpleCommand();
        }
        if (ch === '\n' && heredocs.length > 0) i = readBodies(walk, i + 1, heredocs, level) - 1;
        continue;
      }
    }
    if (word === null && !inHeredoc) {
      word = { from: i, redirect: cmd.redirect, arithmetic: i < arithmeticTo };
      cmd.redirect = false;
    }
    if (ch === '\\') {
      i++;
    } else if (ch === '"' && !inHeredoc) {
      quoted = !quoted;
    } else if (ch === "'" && !inHeredoc && !quoted) {
      if (braces.length === 0 || !braces[braces.length - 1].literal) {
        const close = text.indexOf("'", i + 1);
        i = close === -1 ? text.length : close;
      }
    } else if (ch === '$' && text[i + 1] === '$') {
      i++;
    } else if (ch === '$' && text[i + 1] === "'" && !inHeredoc && !quoted) {
      for (i += 2; i < text.length && text[i] !== "'"; i++) if (text[i] === '\\') i++;
    } else if (ch === '$' && text[i + 1] === '{') {
      const literal = (quoted || quotedBraces > 0) && !PATTERN_EXPANSION_RE.test(text.slice(i, i + WORD_HEAD));
      braces.push({ quoted, literal });
      if (quoted) quotedBraces++;
      quoted = false;
      i++;
    } else if (ch === '}' && braces.length > 0 && !quoted) {
      ({ quoted } = braces.pop());
      if (quoted) quotedBraces--;
    } else if (ch === '$' && (text[i + 1] === '[' || (text[i + 1] === '(' && text[i + 2] === '('))) {
      if (i >= arithmeticTo) arithmeticTo = text[i + 1] === '[' ? textPartner(walk, i + 1, '[', ']') : arithmeticClose(walk, i + 1);
    } else if (ch === '[' && !quoted && word !== null && i > word.from && i - word.from < WORD_HEAD && i >= arithmeticTo
      && (!cmd.named || cmd.declares) && /^[A-Za-z_]\w*$/.test(text.slice(word.from, i))) {
      // Arithmetic only as the subscript of an assignment, `name[…]=` or `name[…]+=`.
      const close = textPartner(walk, i, '[', ']');
      if (close > 0 && (text[close + 1] === '=' || text.startsWith('+=', close + 1))) arithmeticTo = close;
    } else if (ch === '`' || (ch === '$' && text[afterContinued(text, i + 1)] === '(')) {
      const paren = ch === '`' ? i : afterContinued(text, i + 1);
      const inDouble = quoted || quotedBraces > 0;
      const context = spanContext(walk, cmd, word, i, inHeredoc, inDouble);
      const mark = walk.edits.length;
      let close;
      let body;
      let inner;
      if (ch === '`') {
        for (close = i + 1; close < text.length && text[close] !== '`'; close++) if (text[close] === '\\') close++;
        if (close >= text.length) break;
        body = text.slice(i + 1, close).replace(inDouble ? /\\([`\\$"])/g : /\\([`\\$])/g, '$1');
        chargeReader(body.length);
        inner = fillText(newWalk(body, walk.variant, walk.spans), level + 1, false);
      } else {
        close = walkCommands(walk, paren + 1, level + 1, true, false);
        if (close >= text.length) break;
        body = text.slice(paren + 1, close);
        inner = applyEdits(text, walk.edits.splice(mark), paren + 1, close);
      }
      const written = spanWritten(inner, walk.variant, context, walk.spans) ?? (inner === body ? null : `$(${inner})`);
      if (written !== null) walk.edits.push({ from: i, to: close + 1, text: written });
      i = close;
    }
  }
  endWord(Math.min(i, text.length));
  return text.length;
}

// The index of the first character at or after `i` that starts no continued line.
function afterContinued(text, i) {
  let at = i;
  while (text[at] === '\\' && text[at + 1] === '\n') at += 2;
  return at;
}

// The index of the `close` that pairs with the `open` at `i`, or 0 when none does. All pairs are found in one pass.
function partner(walk, i, open, close) {
  let pairs = walk.pairs.get(open);
  if (pairs === undefined) {
    const { text } = walk;
    chargeReader(text.length);
    pairs = new Map();
    walk.pairs.set(open, pairs);
    const opened = [];
    for (let at = 0; at < text.length; at++) {
      if (text[at] === open) opened.push(at);
      else if (text[at] === close && opened.length > 0) pairs.set(opened.pop(), at);
    }
  }
  return pairs.get(i) ?? 0;
}

// Where the arithmetic of the `((` at `i` closes, or 0 when this is none: the `)` that pairs with the second `(` is
// then followed by no `)`, and the two are subshells.
function arithmeticClose(walk, i) {
  const inner = textPartner(walk, i + 1, '(', ')');
  return inner > 0 && walk.text[inner + 1] === ')' ? inner + 1 : 0;
}

// Whether a backslash or a quote stands after `from` and before `to`. Their places are noted in one pass.
function quotedBetween(walk, from, to) {
  if (walk.marks === null) {
    const { text } = walk;
    chargeReader(text.length);
    walk.marks = [];
    for (let at = 0; at < text.length; at++) if (text[at] === '\\' || text[at] === "'" || text[at] === '"') walk.marks.push(at);
  }
  let low = 0;
  let high = walk.marks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (walk.marks[middle] <= from) low = middle + 1;
    else high = middle;
  }
  return low < walk.marks.length && walk.marks[low] < to;
}

// `partner`, with an escaped or quoted `open` or `close` read as text. Where the pair that `partner` finds holds a
// backslash or a quote, one more pass from `i` steps over each backslash pair and quoted text, and is charged.
function textPartner(walk, i, open, close) {
  const { text } = walk;
  const found = partner(walk, i, open, close);
  if (found === 0 || !quotedBetween(walk, i, found)) return found;
  let depth = 0;
  let at = i;
  let end = 0;
  for (; at < text.length && end === 0; at++) {
    const ch = text[at];
    if (ch === '\\') {
      at++;
    } else if (ch === "'" || ch === '"') {
      for (at++; at < text.length && text[at] !== ch; at++) if (ch === '"' && text[at] === '\\') at++;
    } else if (ch === open) {
      depth++;
    } else if (ch === close && --depth === 0) {
      end = at;
    }
  }
  chargeReader(at - i);
  return end;
}

// Fills the unquoted heredoc bodies that start at `from`; returns where the command goes on. A tag with no end line is
// searched for one time: a later search for it could not find it either.
function readBodies(walk, from, heredocs, level) {
  const { text } = walk;
  let at = from;
  for (const heredoc of heredocs.splice(0)) {
    const key = `${heredoc.strip}${heredoc.tag}`;
    const end = walk.unended.has(key) ? null : heredocEnd(text, at, heredoc);
    if (end === null) {
      walk.unended.add(key);
      break;
    }
    if (!heredoc.literal) {
      const body = text.slice(at, end.at);
      const filled = fillText(newWalk(body, walk.variant, walk.spans), level, true);
      if (filled !== body) walk.edits.push({ from: at, to: end.at, text: filled });
    }
    at = end.next;
  }
  return at;
}

// Where the body that starts at `from` ends: { at, next }, the start of its tag line and of the line after, or null.
function heredocEnd(text, from, { strip, tag }) {
  for (let at = from; at < text.length;) {
    let newline = text.indexOf('\n', at);
    if (newline === -1) newline = text.length;
    chargeReader(newline + 1 - at);
    const line = text.slice(at, newline);
    if ((strip ? line.replace(/^\t+/, '') : line) === tag) return { at, next: newline + 1 };
    at = newline + 1;
  }
  return null;
}

// How the text written for the span at `i` is read: `heredoc`, `quoted`, `bare`, `target` (of a redirect), or
// `assigned` (in the unquoted value of an assignment).
function spanContext(walk, cmd, word, i, inHeredoc, quoted) {
  if (inHeredoc) return 'heredoc';
  if (quoted) return 'quoted';
  if (word.redirect) return 'target';
  if (cmd.named && !cmd.declares) return 'bare';
  const head = walk.text.slice(word.from, Math.min(i, word.from + WORD_HEAD));
  return /^[A-Za-z_]\w*(?:\[[^\]\n]*\])?\+?=/.test(head) ? 'assigned' : 'bare';
}

// What an echo or printf writes, as the texts it may be, or null. printedText renders echo; printfOutput decodes the
// printf escapes and conversions printedText leaves unrendered, which the stdin model keeps reading as unknown.
function writtenBy(cmd) {
  if (cmd.base === 'echo') return printedText(cmd);
  const words = cmd.operands.map((w) => w.text);
  // Past `--` a format may start with `-`.
  if (words[0] === '--') words.shift();
  else if (words.length > 0 && words[0].startsWith('-')) return null;
  return words.length === 0 ? null : [printfOutput(words, (n) => chargeReader(n + 1))];
}

// The commands that write nothing, and the separators after which the next command still writes.
const SILENT_COMMANDS = new Set(['true', ':']);
const IN_ORDER_SEPARATORS = new Set([';', '&&', '\n']);

// The texts a span writes whose commands are `cmds`, echo, printf and silent ones in order, or null.
function printedInOrder(cmds, variant) {
  let out = '';
  for (const cmd of cmds) {
    if (cmd === null) return null;
    if (SILENT_COMMANDS.has(cmd.base)) continue;
    const texts = cmd.base === 'echo' || cmd.base === 'printf' ? writtenBy(cmd) : null;
    if (texts === null) return null;
    if (texts.length > 1 && texts[0] !== texts[1]) printedTwoWays = true;
    const added = texts[Math.min(variant, texts.length - 1)];
    out += added;
    if (cmd.base === 'echo' && !hasEchoNoNewline(cmd.operands)) out += '\n';
    chargeReader(added.length + 1);
  }
  return out;
}

function hasEchoNoNewline(operands) {
  for (const w of operands) {
    if (!/^-[neE]+$/.test(w.text)) return false;
    if (w.text.includes('n')) return true;
  }
  return false;
}

// What is written in place of a span with body `body`, or null to leave it.
function spanWritten(body, variant, context, spans) {
  let printed = spans.get(body);
  if (printed === undefined) {
    printed = spanText(body, variant);
    spans.set(body, printed);
  }
  return printed === null ? null : asWritten(printed.text, context, printed.braces);
}

// The text a span with body `body` stands for, or null. Printers in order: what they print. Any other span with one
// (`||`, a pipe, an unknown span inside): a secret name an operand of it names.
function spanText(body, variant) {
  const joined = body.replace(/\\\n/g, '');
  if (!PRINTER_NAME_RE.test(joined.replace(SPELLING_RE, ''))) return null;
  // Read as bash, so that `$'…'` in a printer's words is decoded.
  const { tokens, nested, unreadable } = tokenizeCharged(joined, 'bash');
  if (unreadable) return null;
  const segments = new Map();
  for (const t of tokens) {
    if (t.kind === 'sep' || t.kind === 'heredoc') continue;
    if (!segments.has(t.seg)) segments.set(t.seg, []);
    segments.get(t.seg).push(t);
  }
  const all = [...segments.values()].map((segment) => resolveCommand(commandWords(segment)));
  const cmds = all.filter((cmd) => cmd !== null && (cmd.base === 'echo' || cmd.base === 'printf'));
  const plain = cmds.length > 0 && nested.length === 0 && stdoutGoes(tokens) === null
    // A `$` or a backtick the printer has in single quotes, or escaped, is printed as it is.
    && tokens.every((t) => t.kind !== 'heredoc' && (t.kind !== 'word' || (!t.substituted && !t.dollarBare && !t.dollarDq))
      && (t.kind !== 'sep' || IN_ORDER_SEPARATORS.has(t.text)));
  const printed = plain ? printedInOrder(all, variant) : null;
  // A `{…}` a printer has unquoted is expanded before it prints; one it has quoted is printed, and stays literal.
  const braces = tokens.some((t) => t.braced);
  if (printed !== null) return { text: withoutFinalNewlines(printed.replaceAll('\0', '')), braces };
  for (const cmd of cmds) {
    for (const w of cmd.operands) {
      const named = operandSecretMatch(w.text);
      if (named !== null) return { text: named, braces };
    }
  }
  return null;
}

// `text` without the newlines at its end, by one look from the end: a pattern anchored at the end is tried again from
// each newline of a run that other text follows.
function withoutFinalNewlines(text) {
  let end = text.length;
  while (end > 0 && text[end - 1] === '\n') end--;
  return text.slice(0, end);
}

// `text` written where the span stood so that the shell reads it as bash reads the span. Unquoted text is split at
// blanks and keeps its pattern characters, which the shell expands; an assigned value stays one literal word.
function asWritten(text, context, braces) {
  // A redirect has one word for its target: with a blank it is written as an assigned value, else as a bare one.
  if (context === 'target') return asWritten(text, /[ \t\n]/.test(text) ? 'assigned' : 'bare', braces);
  if (context === 'heredoc') return text.replace(/[\\$`]/g, '\\$&');
  if (context === 'bare') {
    const special = braces ? /(?<!\[)[!^]|[^\w./@:=,%+*?[\]{}!^-]/g : /(?<!\[)[!^]|[^\w./@:=,%+*?[\]!^-]/g;
    return text.split(/[ \t\n]+/).map((field) => field.replace(special, '\\$&')).join(' ');
  }
  if (context === 'quoted') return text.replace(/[\\"$`]/g, '\\$&');
  // #7978: the second fill does not know the quotes around a span, so its one word has no quote and no escape: every
  // character that could end the word or a quote is written as `_`. The word stays one word in `bash -c '…'` too, and a
  // name at its end stays. The first fill has the value as it is.
  if (context === 'word') return withoutFinalNewlines(text).replace(/[^\w./@:=,%+-]/g, '_');
  // An escaped newline disappears in the shell, so a value with a blank is quoted.
  return /[ \t\n]/.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : text.replace(/[^\w./@:=,%+-]/g, '\\$&');
}

// The file a program reads through the form of its words (`dd if=`, a `gh api` field or httpie item, an option of
// READING_OPTIONS) that names a secret, or null. Run on words as filled: by a span, by xargs, for find's `{}`.
function programReadsSecret(base, operands) {
  if (DD_NAMES.has(base)) {
    const input = operands.find((w) => ddInputNamesSecret(w.text));
    if (input !== undefined) return input.text;
  }
  return requestItemSecretRead(base, operands) ?? optionSecretRead(base, operands);
}
const readsByForm = (base) => DD_NAMES.has(base) || READING_OPTIONS.has(base) || base === 'gh' || base === 'http' || base === 'https';

// How often `replaceStr` occurs in `operands`: a fill writes each word that many times, so it is charged first.
const occurrences = (operands, replaceStr) => operands.reduce((n, w) => n + w.text.split(replaceStr).length - 1, 0);

// The block for the words xargs gives such a program, put into its operands as xargs puts them (at the replace string,
// else after them), or null. The words are what the stdin model, the commands piped in (also through `cat` and `tee`)
// and its own here-strings and heredocs write, an expansion in them as written, split as xargs may split them.
function xargsFilledRead(base, subOperands, replaceStr, delimiter, s, bySeg, sepAfter, ctx) {
  if (!readsByForm(base) || replaceStr === '') return null;
  const lists = [(resolvedStdin(xargsStdinFrom) || NO_STDIN).texts, hereStringTargets(bySeg.get(s) || []),
    ...((heredocBodiesBySegMap.get(bySeg) || new Map()).get(s) || []).map(heredocTexts)];
  for (const words of pipeSources(s, bySeg, sepAfter, ctx)) lists.push(reconstructedScripts(words, ctx, STAGE_OF.get(words).feeds));
  const split = delimiter === null ? null : xargsDelimiter(delimiter);
  const size = subOperands.reduce((n, w) => n + w.text.length + XARGS_WORD_WORK, 0);
  const times = replaceStr === null ? 0 : occurrences(subOperands, replaceStr);
  // A Set, as before #7979: each text is filled one time.
  for (const text of new Set(gatherTexts(lists))) {
    const words = xargsStdinWords([text], split);
    if (replaceStr === null) {
      chargeScan(size + XARGS_WORD_WORK * words.length);
      const named = programReadsSecret(base, [...subOperands, ...words]);
      if (named !== null) return secretRead(named);
      continue;
    }
    chargeScan(words.reduce((n, w) => n + size + times * w.text.length, 0));
    for (const word of words) {
      const named = programReadsSecret(base, subOperands.map((w) => ({ text: w.text.split(replaceStr).join(word.text) })));
      if (named !== null) return secretRead(named);
    }
  }
  return null;
}

// What echo prints for `text` when it reads escapes (bash's -e, zsh, dash): the single-character escapes, `\0NNN`
// octal, `\xHH`, `\uHHHH` and `\UHHHHHHHH`; `\c`, which ends the output, is read as nothing, so what follows is
// still judged, and any other escape keeps its backslash.
const ECHO_ESCAPES = new Map([
  ['a', '\x07'], ['b', '\b'], ['c', ''], ['e', '\x1b'], ['E', '\x1b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'],
  ['v', '\v'], ['\\', '\\'],
]);
function echoEscaped(text) {
  return text.replace(/\\(0[0-7]{0,3}|x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[\s\S]?)/g, (m, esc) => {
    if (ECHO_ESCAPES.has(esc)) return ECHO_ESCAPES.get(esc);
    if (esc.startsWith('0')) return String.fromCharCode(parseInt(esc.slice(1) || '0', 8) & 0xff);
    if (esc.length < 2) return m;
    const code = parseInt(esc.slice(1), 16);
    if (esc[0] === 'x') return String.fromCharCode(code);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

// The words xargs may read from `texts`: each text, its lines, its pieces at the `-d`/`-0` delimiter `split` when
// one is given, else the text with the quotes and backslashes xargs removes taken out (`.e"n"v` is `.env`) and its
// blank-separated pieces, and its pieces between blanks, quotes, backslashes and other common delimiters (`,` `;`
// `:` `|` `=`, NUL), so a name is found however xargs splits it.
const XARGS_WORD_WORK = 16;
function xargsStdinWords(texts, split) {
  const words = [];
  // Charged to the scan, a word as a run of characters, since every xargs a group, shell or function holds reads
  // the same stdin again.
  for (const text of texts) chargeScan(XARGS_WORD_WORK * (text.length + 1));
  for (const text of texts) {
    words.push(text, ...text.split('\n'), ...text.split(/[\s"'\\,;:|=\0]+/));
    if (split !== null) words.push(...text.split(split));
    else words.push(...xargsUnquoted(text).split(/\s+/));
  }
  return words.filter((text) => text !== '').map((text) => ({ text }));
}

// The character a `-d` value names as GNU xargs reads it: one character, or a `\` escape (`\n`, `\t`, `\0`, `\\`,
// octal `\NNN`, hex `\xHH`). null for anything else, which xargs rejects or this does not decode.
const XARGS_DELIMITER_ESCAPES = new Map([['a', '\x07'], ['b', '\b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v'], ['\\', '\\']]);
function xargsDelimiter(text) {
  if (text.length === 1) return text;
  if (text.length === 2 && text[0] === '\\' && XARGS_DELIMITER_ESCAPES.has(text[1])) return XARGS_DELIMITER_ESCAPES.get(text[1]);
  const code = /^\\([0-7]{1,3})$/.exec(text) || /^\\x([0-9A-Fa-f]{1,2})$/.exec(text);
  if (code === null) return null;
  return String.fromCharCode(parseInt(code[1], text[1] === 'x' ? 16 : 8) & 0xff);
}

// The file or descriptor an input redirect in `segTokens` gives fd 0 (`< list`, `0<> list`, `<&3`), else null.
function stdinRedirect(segTokens) {
  for (let k = 0; k < segTokens.length; k++) {
    const t = segTokens[k];
    if (t.kind !== 'op' || !t.read) continue;
    if (/^0?<&[1-9]/.test(t.text)) return t.text;
    // `<>` (read and write) is one op (#5492's tokenizer).
    if (!/^0?<>?$/.test(t.text)) continue;
    return segTokens[k + 1] && segTokens[k + 1].kind === 'word' ? segTokens[k + 1].text : t.text;
  }
  return null;
}

// #6282: the words with each `replaceStr` (an xargs replace string, find's `{}`) replaced by `"$@"`, which stands
// for the words the guard does not see, so a script that holds one is scanned with no search carve-out: `-I{} sh -c
// 'grep .env {}'` given `-eKEY` makes `.env` a file. The same array when nothing is replaced.
function withUnseenWords(words, replaceStr) {
  if (!replaceStr || !words.some((w) => w.text.includes(replaceStr))) return words;
  return words.map((w) => ({ ...w, text: w.text.split(replaceStr).join('"$@"') }));
}

// A stdin word as xargs hands it to the sub-command: quotes and backslashes removed.
function xargsUnquoted(text) {
  return text.replace(/["'\\]/g, '');
}

// `… | xargs [-I STR] SHELL -c [SCRIPT]` where the script is the piped word itself (no operand after -c, or the
// operand is the replace string) or contains the replace string: each upstream operand, as xargs hands it on
// (quotes and backslashes removed), is read as the script, or substituted into it, for each of `replaceStr`, one
// string or a list. The scripts are every word shellScriptOperands finds, and the piped word itself when any of its
// readings has none (`… | xargs sh -c --`).
function scanXargsShellScripts(shellOperands, replaceStr, upstream, depth, ctx) {
  const replaceStrs = Array.isArray(replaceStr) ? replaceStr : [replaceStr];
  const { scripts, scriptless } = shellScriptOperands(shellOperands);
  if (scriptless) scripts.unshift(undefined);
  for (const rep of replaceStrs) {
    for (const script of scripts) {
      const hit = xargsShellScriptsRead(script, rep, upstream, depth, ctx);
      if (hit) return hit;
    }
  }
  return null;
}

// scanXargsShellScripts for one `script` operand (undefined: none). The
// script is tested for the replace string once, not once per word, and the
// verdict is kept per word list, script, replace string and the shell variables
// in scope, which the script's git commands read (#5492), since `find` can
// run the same xargs once per action. A word that is the whole script is
// charged as printed text is; a script the word is put into is read as next
// reads it.
const xargsShellScriptVerdicts = new WeakMap();
function xargsShellScriptsRead(script, replaceStr, upstream, depth, ctx) {
  let byScope = xargsShellScriptVerdicts.get(upstream);
  if (!byScope) xargsShellScriptVerdicts.set(upstream, (byScope = new Map()));
  let found = byScope.get(ctx.shellVars);
  if (!found) byScope.set(ctx.shellVars, (found = new Map()));
  const key = JSON.stringify([depth, replaceStr, script ? script.text : null]);
  if (!found.has(key)) found.set(key, findXargsShellScriptRead(script, replaceStr, upstream, depth, ctx));
  return found.get(key);
}
function findXargsShellScriptRead(script, replaceStr, upstream, depth, ctx) {
  const whole = !script || (replaceStr !== null && script.text === replaceStr);
  const parts = whole || replaceStr === null || replaceStr === '' ? null : script.text.split(replaceStr);
  if (!whole && (parts === null || parts.length < 2)) return null;
  // Past the nesting limit a script is not read, only held as too deep
  // (readEachWay): the first one that is not blank does that, and a blank one
  // nothing. So there no script is built: a part or word that is not blank is
  // held in its place, and a blank word put into blank parts is skipped.
  const deep = depth >= MAX_NESTING_DEPTH;
  const blankParts = whole || parts.every((p) => p.trim() === '');
  const seen = new Set();
  for (const w of upstream) {
    if (!whole && w.judged) continue;
    const word = xargsUnquoted(w.text);
    if (seen.has(word)) continue;
    seen.add(word);
    if (whole) chargeReader((word.length + 1) * PRINTED_WORD_COST);
    if (deep && blankParts && word.trim() === '') continue;
    const read = deep && !blankParts ? parts.find((p) => p.trim() !== '') : whole || deep ? word : parts.join(word);
    const hit = findSecretRead(read, depth + 1, ctx);
    if (hit || deep) return hit;
  }
  return null;
}

// `find … -exec CMD … ;` / `+` (also -execdir, -ok, -okdir): a shell among the action commands is read through
// scanShellInterpreter, so `find . -exec sh -c 'cat .env' \;` reads its script; any other action command is read
// as scanLaunchedCommand reads it.
// The words of each action's command, up to its `;` or `{} +`; the debugger check reads them too (#6147).
function findActionCommands(operands) {
  const actions = [];
  for (let i = 0; i < operands.length; i++) {
    if (!FIND_ACTIONS.has(operands[i].text)) continue;
    const action = [];
    let j = i + 1;
    while (j < operands.length && operands[j].text !== ';' && !(operands[j].text === '+' && operands[j - 1].text === '{}')) action.push(operands[j++]);
    i = j;
    actions.push(action);
  }
  return actions;
}
// The file a program reads through the form of its words once `{}` is filled with a piece of a protected name, or null.
function formReadsFilled(base, operands) {
  if (!readsByForm(base) || !operands.some((w) => w.text.includes('{}'))) return null;
  const size = operands.reduce((n, w) => n + w.text.length + XARGS_WORD_WORK, 0);
  const times = occurrences(operands, '{}');
  chargeScan(NAME_FRAGMENTS.reduce((n, piece) => n + size + times * piece.length, 0));
  for (const piece of NAME_FRAGMENTS) {
    const named = programReadsSecret(base, operands.map((w) => ({ text: w.text.split('{}').join(piece) })));
    if (named !== null) return named;
  }
  return null;
}
// find puts each path it matches for `{}`, so a word that joins a protected name's start or end to it may name that
// file (`cat {}env`, `sh -c 'cat .{}'`); the path itself being one is not covered. A command that only takes names
// reads none of its words.
function findHeldRead(action, depth, ctx) {
  for (const cmd of commandReadings(action)) {
    if (NON_READING_COMMANDS.has(cmd.base) && !addedWordsAreRead(cmd.base, cmd.operands, ['{}'])) continue;
    const held = heldSecretName(SHELL_INTERPRETERS.has(cmd.base), cmd.operands, '{}', depth, ctx)
      ?? formReadsFilled(cmd.base, cmd.operands);
    if (held !== null) return secretRead(held);
  }
  return null;
}
function scanFindActions(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx) {
  for (const action of findActionCommands(operands)) {
    const joined = findHeldRead(action, depth, ctx);
    if (joined) return joined;
    const hit = scanLaunchedCommand(action, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings);
    if (hit) return hit;
    const unseen = withUnseenWords(action, '{}');
    if (unseen !== action) {
      const unseenHit = scanLaunchedCommand(unseen, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings);
      if (unseenHit) return unseenHit;
    }
  }
  return null;
}

// A command another program launches (a find action, a `watch -x` command): a shell is read through
// scanShellInterpreter, and the launchers that re-interpret a string (eval, watch, xargs) are read as they are at the
// top level. Its prefix's files and variables count as a top-level command's do (#5492). Anything else is rescanned
// as the command it is, so the git and ssh scans see it (`find . -exec git rebase -x …`, #5492); its operands are
// also the launcher's, which the ordinary check reads. That rescan is at the launcher's depth: the launched words are
// the launcher's own, not a new script body, and each rescan holds fewer of them, so it ends.
// Each reading of the command (commandReadings), the earlier first. The rescan of anything else reads the words
// themselves, whatever the reading, so it runs once (#5492): once per reading would double at each `time` stage. With
// `rescans` false it does not run.
const RESCAN_WORDS = Symbol('rescan the launched words');
function scanLaunchedCommand(words, s, bySeg, sepAfter, depth, reading, ctx, heredocs = [], hereStrings = [], rescans = true) {
  let rescan = false;
  for (const cmd of commandReadings(words)) {
    const hit = scanLaunched(cmd, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings);
    if (hit === RESCAN_WORDS) rescan = true;
    else if (hit) return hit;
  }
  if (!rescan || !rescans) return null;
  // The launcher's stdin goes with the words it launches (#5492): a heredoc body as a here-string.
  const stdin = gatherTexts([...heredocs.map(heredocTexts), hereStrings]).map((text) => `<<< ${shellQuote(text)}`);
  return rescanCommand([...words.map((w) => shellQuote(w.text)), ...stdin].join(' '), depth, ctx);
}

function scanLaunched(cmd, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings) {
  const saved = ctx.shellVars;
  ctx.shellVars = shellVarFrame(saved, cmd.assigns);
  try {
    const sourced = startupFileRead(cmd, cmd.base, true, heredocs, hereStrings, s, bySeg, sepAfter, depth, ctx);
    if (sourced) return sourced;
    for (const file of cmd.reads) if (namesSecret(file)) return secretRead(file);
    if (SHELL_INTERPRETERS.has(cmd.base)) return scanShellInterpreter(cmd.operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
    if (cmd.base === 'eval') return scanEval(cmd.operands, depth, ctx);
    if (cmd.base === 'watch') return scanWatch(cmd.operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx);
    if (cmd.base === 'parallel' || cmd.base === 'sem') return scanParallel(cmd.operands, s, bySeg, sepAfter, depth, reading, ctx);
    if (cmd.base === 'xargs') {
      return scanXargsPipe(cmd.operands, s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings)
        || scanXargsPipeWords(cmd.operands, s, bySeg, sepAfter, depth, reading, ctx);
    }
    return RESCAN_WORDS;
  } finally {
    ctx.shellVars = saved;
  }
}

// procps `watch [options] command…`: without -x/--exec the operands are joined with spaces and handed to
// `sh -c`, so the joined string is a shell script (quotes inside an operand are removed a second time:
// `watch cat '".env"'` runs `cat .env`, and `watch 'cat .env'` is a whole script). With -x/--exec the command
// runs without a shell and its operands are plain words, which the ordinary check judges as before.
// The options that take a value in a separate word (procps `watch`): -n/--interval <secs>, -q/--equexit <cycles> (#6433).
// Every other option is a flag, or carries its value in the same word (`--differences=permanent`).
const WATCH_VALUE_SHORT = 'nq';
// procps-ng watch's long options; getopt_long takes any unambiguous prefix (`--int 1`, `--equ 2`, `--ex`).
const WATCH_LONG_OPTIONS = ['beep', 'color', 'no-color', 'differences', 'errexit', 'chgexit', 'equexit', 'exec', 'help', 'interval',
  'no-linewrap', 'precise', 'no-rerun', 'no-title', 'version'];
function scanWatch(operands, heredocs, hereStrings, s, bySeg, sepAfter, depth, reading, ctx) {
  let exec = false;
  let k = 0;
  for (; k < operands.length; k++) {
    const text = operands[k].text;
    if (text === '--') { k++; break; }
    if (!text.startsWith('-') || text === '-') break;
    if (text.startsWith('--')) {
      const option = longOption(text, WATCH_LONG_OPTIONS); // null: getopt rejects it, nothing to locate
      if (option === 'exec') exec = true;
      else if ((option === 'interval' || option === 'equexit') && !text.includes('=')) k++;
      continue;
    }
    for (let c = 1; c < text.length; c++) {
      if (text[c] === 'd') break; // `-d[VALUE]`: an optional value is attached, so the rest of the word is not options
      if (text[c] === 'x') exec = true;
      if (WATCH_VALUE_SHORT.includes(text[c])) {
        if (c === text.length - 1) k++; // `-n 5`: the value is the next word; `-n5` carries it
        break;
      }
    }
  }
  if (k >= operands.length) return null;
  // -x/--exec: no shell re-reads the operands (`watch -x cat '".env"'` reads a file named `".env"`), but the command
  // itself may be a shell or a launcher that does (`watch -x sh -c 'cat .env'`).
  if (exec) return scanLaunchedCommand(operands.slice(k), s, bySeg, sepAfter, depth, reading, ctx, heredocs, hereStrings);
  return findSecretRead(operands.slice(k).map((w) => w.text).join(' '), depth + 1, ctx);
}

// GNU parallel and `sem` (its `--semaphore` alias) (#6419). Parallel runs its command words through a shell when they
// are one string, runs a shell given as the command, takes its arguments from stdin the way xargs does, and with no
// command runs each argument after `:::` (or each stdin line) as one. The command is the words after parallel's own
// options up to the first argument separator; the words after it are arguments, which the ordinary operand check
// reads. `parallel cat :::: list` reads names from a file the guard cannot see: a documented gap.
const PARALLEL_SEPARATORS = new Set([':::', '::::', ':::+', '::::+']);
// Short options that take a value in the next word (or attached).
const PARALLEL_VALUE_SHORT = 'aCdEIjJLlNnPsS';
// Long options that take a value, and the flags; a word is matched exactly, else as the unambiguous abbreviation
// getopt_long takes. A valued option missed here would leave its value to be read as the command, so the lists are the
// man page's.
const PARALLEL_VALUE_LONG = ['--arg-file', '--arg-file-sep', '--arg-sep', '--argsep', '--basefile', '--block', '--block-size',
  '--blocksize', '--cleanup-basefile', '--colsep', '--delay', '--delimiter', '--env', '--eof', '--halt', '--header', '--hostgroups-sep',
  '--id', '--jobs', '--joblog', '--limit', '--load', '--max-args', '--max-line-length', '--max-procs', '--max-replace-args',
  '--memfree', '--memsuspend', '--nice', '--parens', '--plus-sep', '--profile', '--recend', '--recstart', '--results', '--retries',
  '--return', '--rpl', '--semaphorename', '--semaphoretimeout', '--shebang-wrap-sep', '--sqlandworker', '--sqlmaster', '--sqlworker',
  '--sshdelay', '--sshlogin', '--sshloginfile', '--slf', '--tagstring', '--termseq', '--timeout', '--tmpdir', '--total-jobs',
  '--transfer-file', '--trim', '--workdir', '--wd', '--xapply-sep'];
const PARALLEL_FLAG_LONG = ['--bar', '--bg', '--cat', '--citation', '--compress', '--dry-run', '--eta', '--fifo', '--filter-hosts',
  '--group', '--help', '--keep-order', '--line-buffer', '--linebuffer', '--link', '--nonall', '--onall', '--pipe', '--pipepart',
  '--plain', '--plus', '--progress', '--quote', '--replace', '--retry-failed', '--semaphore', '--shellquote', '--shuf', '--silent',
  '--tag', '--tmux', '--tty', '--ungroup', '--verbose', '--version', '--xargs', '--xapply'];
function parallelLongTakesValue(name) {
  if (PARALLEL_FLAG_LONG.includes(name)) return false;
  if (PARALLEL_VALUE_LONG.includes(name)) return true;
  if (name.length < 4) return false;
  const valued = PARALLEL_VALUE_LONG.some((option) => option.startsWith(name));
  return valued && !PARALLEL_FLAG_LONG.some((option) => option.startsWith(name));
}
// `.env.example` through `{.}` is `.env`, through `{/.}` too; a perl expression can strip anything: so when the
// command holds one, a word is judged with each extension taken off as well.
function parallelDerivedWords(text) {
  const out = [text];
  let word = text.slice(text.lastIndexOf('/') + 1);
  out.push(word);
  while (word.lastIndexOf('.') > 0) {
    word = word.slice(0, word.lastIndexOf('.'));
    // Each word made is read again, so the words together grow with the square of the dots.
    chargeReader(word.length + 1);
    helperSteps += word.length + 1;
    out.push(word);
  }
  return out;
}
function scanParallel(operands, s, bySeg, sepAfter, depth, reading, ctx) {
  let k = 0;
  let dataMode = false;
  for (; k < operands.length; k++) {
    const text = operands[k].text;
    if (text === '--') { k++; break; }
    if (!text.startsWith('-') || text === '-') break;
    if (text.startsWith('--')) {
      const name = text.split('=')[0];
      if (name === '--pipe' || name === '--pipepart') dataMode = true;
      if (!text.includes('=') && parallelLongTakesValue(name)) k++;
      continue;
    }
    for (let c = 1; c < text.length; c++) {
      if (PARALLEL_VALUE_SHORT.includes(text[c])) {
        if (c === text.length - 1) k++; // `-j 4`: the value is the next word; `-j4` carries it
        break;
      }
    }
  }
  let end = k;
  while (end < operands.length && !PARALLEL_SEPARATORS.has(operands[end].text)) end++;
  const command = operands.slice(k, end);
  const args = operands.slice(end).filter((w) => !PARALLEL_SEPARATORS.has(w.text));
  const derives = command.some((w) => w.text.includes('{.') || w.text.includes('{/.') || w.text.includes('{='));
  const judge = (words) => {
    for (const w of words) {
      for (const text of derives ? parallelDerivedWords(w.text) : [w.text]) if (operandNamesSecret(text)) return secretRead(w.text);
    }
    return null;
  };

  // What parallel reads on stdin: piped operands, a here-string, a heredoc body.
  const hereTexts = hereStringTargets(bySeg.get(s) || []);
  const bodies = (heredocBodiesBySegMap.get(bySeg) || new Map()).get(s) || [];
  const { op, prevSeg } = precedingOp(s, bySeg, sepAfter);
  const piped = (op === '|' || op === '|&') && prevSeg >= 0;
  const prevCmd = piped ? resolveCommand((bySeg.get(prevSeg) || []).filter((t) => t.kind === 'word')) : null;

  if (command.length === 0) {
    // No command: each argument after `:::` and each stdin line is one. Stdin is read as a stdin-mode shell's
    // (scanShellStdin): heredoc bodies, here-strings and every stage piped in.
    for (const w of args) {
      const hit = findSecretRead(w.text, depth + 1, ctx);
      if (hit) return hit;
    }
    return scanShellStdin(bodies, hereTexts, s, bySeg, sepAfter, depth, ctx);
  }
  // One command string is a shell script; several words are joined into one as `watch` does.
  const script = findSecretRead(command.map((w) => w.text).join(' '), depth + 1, ctx);
  if (script) return script;
  const launched = scanLaunchedCommand(command, s, bySeg, sepAfter, depth, reading, ctx);
  if (launched) return launched;
  const argHit = derives ? judge(args) : null;
  if (argHit) return argHit;
  // With `--pipe` stdin is the command's data, not names it is given.
  if (dataMode) return null;
  const stdinWords = [
    ...gatherTexts([hereTexts]).flatMap((text) => splitOutsideParams(text)).map((text) => ({ text })),
    ...gatherTexts(bodies.map(heredocTexts)).flatMap((text) => splitOutsideParams(text)).map((text) => ({ text })),
    ...(prevCmd ? prevCmd.operands : []),
  ];
  const stdinHit = judge(stdinWords);
  if (stdinHit) return stdinHit;
  if (stdinWords.length === 0) return null;
  // The same inference as xargs's, with `{}` as the replace string.
  return scanXargsPipe([{ text: '-I{}' }, ...command], s, bySeg, sepAfter, depth, reading, ctx);
}

// ---------------------------------------------------------------------------
// Emission
// ---------------------------------------------------------------------------

const PATTERN_TEXT = '.env, .env.<suffix> (except .env.example/.sample/.template/.dist), .secrets';

function reasonFor(code, tool, target, via = []) {
  if (code === 'command-too-large') {
    return `Secret read guard: this Bash command is over ${MAX_COMMAND_LENGTH} characters and ` +
      'cannot be checked for secret-file reads. Split it into smaller commands.';
  }
  if (code === 'nesting-too-deep') {
    return `Secret read guard: this Bash command nests shells or substitutions more than ${MAX_NESTING_DEPTH} levels deep, ` +
      'so the innermost body cannot be checked for secret-file reads. Flatten it or split it into smaller commands.';
  }
  if (code === 'command-too-complex') {
    return 'Secret read guard: this Bash command is nested deep enough to overflow the parser, or ' +
      'needs more work than the scan allows (its nested scripts, git configuration, aliases or URLs ' +
      `included, up to ${MAX_SCAN_WORK} units), so it cannot be checked for secret-file reads. ` +
      'Split it into smaller commands.';
  }
  if (code === 'glob-too-complex' && tool === 'Bash') {
    return `Secret read guard: the Bash word '${target}' brace-expands to more than ${MAX_GLOB_ALTERNATIVES} ` +
      'words, and some of them could name a secret file, an option or a command, or move another word out of ' +
      'a slot the guard skips, so they cannot be checked for secret-file reads. Use fewer alternatives.';
  }
  if (code === 'brace-word-unreadable') {
    return `Secret read guard: the Bash word '${target}' has a brace group that cannot be read word by word: a ` +
      'CR, `<( )` or `>( )` runs into it before it closes, a `(` an extglob or zsh glob takes on follows it, or one ' +
      'of its words does not read back as one, so it cannot be checked for secret-file reads. Quote the braces, or ' +
      'put a space before the substitution.';
  }
  if (code === 'glob-too-complex') {
    return `Secret read guard: the Grep glob '${target}' expands to more than ${MAX_GLOB_ALTERNATIVES} ` +
      'alternatives, or holds too many brace groups to expand, and cannot be checked for ' +
      'secret-file matches. Use a narrower glob.';
  }
  if (code === 'alias-too-complex') {
    return `Secret read guard: the git aliases in this command ('${target}') expand more than ${MAX_ALIAS_HOPS} ` +
      `hops deep, ${MAX_ALIAS_EXPANSIONS} times or past the scan budget, and cannot be checked for ` +
      'secret-file reads. Run the expanded git command instead.';
  }
  if (code === 'xargs-stdin-unrendered') {
    return `Secret read guard: xargs takes the names its command reads from what '${target}' prints, which uses an ` +
      "escape or conversion this hook does not render to check for secret-file names. Use printf '%s\\n' and plain names.";
  }
  if (code === 'xargs-delimiter-undecodable') {
    return `Secret read guard: xargs splits the names its command reads at the delimiter '${target}', which this ` +
      'hook cannot decode to check them for secret-file names. Give -d one character or a single escape.';
  }
  if (code === 'xargs-input-unseen') {
    return `Secret read guard: xargs takes the names its command reads from '${target}', which this hook cannot ` +
      'read to check for secret-file names. Pass the names on the command line, or pipe them from echo or printf.';
  }
  if (code === 'split-string-too-deep') {
    return `Secret read guard: this Bash command nests env -S strings more than ${MAX_NESTING_DEPTH} deep, ` +
      'so the command they run cannot be checked. Run that command without the nested env -S strings.';
  }
  if (code === 'debugger-cli-spawn') {
    return `Debugger spawn guard: this Bash command launches the debugger as a CLI process ('--agent ${target}'). ` +
      'A shell-spawned debugger runs detached, returns no structured result, and the debug checkpoint never advances. ' +
      'Spawn it with the Agent tool instead: Agent(subagent_type="gsd-debugger", run_in_background=false, ...) ' +
      'and wait for its structured return.';
  }
  if (code === 'ansi-c-unterminated') {
    return `Secret read guard: the $'…' quote at ${target} never closes, so the rest of this Bash ` +
      'command cannot be checked for secret-file reads. Close the quote, or use plain quotes.';
  }
  if (code === 'ansi-c-undecodable') {
    return `Secret read guard: the $'…' word at ${target} has no single value to check for a ` +
      'secret-file name: it holds a NUL, which shells cut differently, or a code point zsh ' +
      'refuses. Spell the word with plain quotes, or let the command decode the bytes itself ' +
      "(printf '\\xNN').";
  }
  if (code === 'shell-form-unread') {
    return `Secret read guard: this Bash command has ${target}, which this hook does not read with certainty, so ` +
      'it cannot be checked for secret-file reads. Write the command in the plain form: one command for each step, ' +
      'with plain words, plain redirects and plain quotes.';
  }
  const chain = via.length ? ` (via ${via.join(' → ')})` : '';
  return `Secret read guard: ${tool} would read '${target}'${chain}, which matches a protected secret-file ` +
    `pattern (${PATTERN_TEXT}). Secret values must not be read into the conversation. ` +
    'If you need a specific value, ask the user for it; if you need the variable NAMES, ' +
    'read the non-secret template (.env.example) instead.' +
    (tool === 'Bash' && exemption.configured
      ? ' Files the project lists under hooks.secret_read_exempt are readable from Bash only by their absolute path.'
      : '');
}

// stdout gets the typed JSON block; stderr gets the plain reason string
// (Kimi's hook bus reads stderr verbatim back to the model — #3911). `via`,
// the git steps a Bash read was reached through, is present only when there
// are some.
function emitBlock(code, tool, target, via = []) {
  const reason = reasonFor(code, tool, target, via);
  deny({ decision: 'block', code, tool, path: target, reason, ...(via.length ? { via } : {}) }, reason);
}

// Strips a `module:` prefix so Kimi's `kimi_cli.tools.file:Grep` (not in the
// KIMI_TOOL_NAMES map — Grep has the same name on both buses) matches.
function bareToolName(raw) {
  return typeof raw === 'string' ? raw.slice(raw.lastIndexOf(':') + 1) : '';
}

// #2304: Kimi's native hook bus delivers Kimi's tool vocabulary in the
// payload (ReadFile / Shell) and `path` instead of `file_path`; the map and
// normalizer below are the byte-identical copy every guard carries (bound by
// tests/kimi-guard-normalization-parity.test.cjs — do not edit locally).
// Grep keeps its name on Kimi and is not in the map; bareToolName() above
// strips the module prefix for it.
const KIMI_TOOL_NAMES = new Map([['WriteFile', 'Write'], ['StrReplaceFile', 'Edit'], ['ReadFile', 'Read'], ['Shell', 'Bash']]);
function normalizeKimiPayload(data) {
  // #2595 (review nit): `JSON.parse('null')` is null, and null/primitive
  // payloads reached the `data.tool_name` read below and threw — falsifying
  // this function's own "total over the inputs JSON can express" claim, which
  // property (e) now tests directly. Harmless in practice (a null payload has
  // nothing to guard, and the throw landed in the same fail-open catch as the
  // exit-0 it now takes deliberately) but the claim should be true as stated.
  if (data === null || typeof data !== 'object') return data;
  const raw = data.tool_name;
  if (typeof raw !== 'string') return data;
  const mapped = KIMI_TOOL_NAMES.get(raw.slice(raw.lastIndexOf(':') + 1));
  if (!mapped) return data;
  data.tool_name = mapped;
  if (data.tool_response === undefined && data.tool_output !== undefined) {
    data.tool_response = data.tool_output;
  }
  const input = data.tool_input;
  if (input && typeof input === 'object') {
    // #2547 (review): Kimi's `path` is AUTHORITATIVE — it must win outright,
    // not merely fill in when `file_path` happens to be absent. kimi-cli's file
    // tools carry no `file_path` field at all (src/kimi_cli/tools/file/write.py,
    // replace.py, @ 4a550ef — the SHA #2547 pins), and soul/toolset.py hands the
    // model's raw json-parsed
    // arguments to PreToolUse verbatim, doing typed validation only later inside
    // tool.call() — after the hook has already decided. So a `file_path` in a
    // Kimi payload is ALWAYS model-supplied, and under the old `=== undefined`
    // condition it SHADOWED the field kimi-cli actually executes on. A payload
    // pairing a cross-root `path` with a spurious `file_path: ""` left every
    // guard reading an empty string and exiting 0, while the identical write
    // without the extra key blocked — a bypass needing no crash at all. The same
    // shadowing also preserved a NON-STRING `file_path` (`[]`), which threw
    // inside gsd-worktree-path-guard's path.isAbsolute() and reached its outer
    // `catch { process.exit(0) }`: the same crash-to-allow this fix closes
    // elsewhere, reached through the guard's own read rather than through
    // normalization. Overwriting can only ever narrow what a guard inspects to
    // the path that will actually be written, so it cannot under-block.
    if (typeof input.path === 'string') {
      input.file_path = input.path;
    }
    const edits = Array.isArray(input.edit) ? input.edit
      : (input.edit && typeof input.edit === 'object') ? [input.edit] : [];
    if (edits.length) {
      // #2547: `e?.old`, not `e.old` — `??` guards the value, not the
      // dereference, so a NULLISH entry (`edit: [null]`) threw a TypeError
      // here. normalizeKimiPayload runs before any tool dispatch, so that throw
      // reached each guard's outer `catch { process.exit(0) }` and silently
      // downgraded a should-BLOCK call into an allow. (A string/number entry
      // never threw — `('x').old` is a legal read yielding undefined.)
      //
      // The String() coercion is guarded for the same reason: `{"toString":
      // null}` is valid JSON that throws "Cannot convert object to primitive
      // value", which is the identical crash-to-allow with a different
      // trigger. Degrading only the non-coercible entry to '' keeps
      // stringification intact for every value that CAN coerce (numbers,
      // arrays, plain objects), so nothing downstream — including
      // gsd-prompt-guard's scan of new_string — loses content it saw before.
      const editText = (v) => { try { return String(v ?? ''); } catch { return ''; } };
      // #2595 (review Major 2): reconstruct UNCONDITIONALLY, mirroring the
      // `path` decision above rather than merely filling in when the field
      // happens to be absent. kimi-cli's StrReplaceFile schema is `path` +
      // `edit` only (src/kimi_cli/tools/file/replace.py @ 4a550ef) — it carries
      // no `old_string`/`new_string` at all, so either field appearing in a
      // Kimi payload is ALWAYS model-supplied, exactly like `file_path`. Under
      // the old `=== undefined` condition a model-supplied `new_string: ""`
      // SHADOWED the reconstruction, leaving gsd-prompt-guard's injection scan
      // reading '' and exiting at its `if (!content)` before it ever saw the
      // real `edit[].new` — a one-key bypass of the very scan this fix's
      // guarded coercion exists to keep fed. A `typeof` test would NOT close
      // it: a benign non-empty string shadows just as effectively as ''.
      input.old_string = edits.map((e) => editText(e?.old)).join('\n');
      input.new_string = edits.map((e) => editText(e?.new)).join('\n');
    }
  }
  return data;
}

// The Bash path's scans of `command`: one pass per reading of ENV_S_READINGS, in
// its order (#5514), all on the one budget scanBashReadings sets for the command, so the
// readings together do no more work than one scan may. Returns the block the
// hook emits (null when none) and whether a scan threw. A read or a launch a pass
// finds is returned before the next reading runs, so nothing a later reading does
// can lose it. Any other block (`command-too-complex`, an undecodable `$'…'` word)
// is returned at once too while no split option has been met, as `next` emits it;
// once one has, it is held and returned after the last reading, unless a later one
// names a read or a launch, as findSecretRead ranks its own readings. Each of the
// three scans (the secret scan with its heredoc readings, then the spawn check, then
// the grammar scan of #5267, scanBashByGrammar) runs under its own catch. A stack overflow there is held as `command-too-complex`, the
// deny main's catch gives one; any other error finds nothing. Either way the scans
// after it still run, and the command gets the crash verdict only when nothing
// denies it (main). Tests call it in process with a small budget, and can pass the
// spawn check (`spawnCheck`): no command is known that overflows it alone.
function readBashReadings(command, spawnCheck) {
  splitSeen = false;
  splitTooDeep = false;
  let threw = false;
  let held = null;
  const attempt = (scan) => {
    try {
      return scan();
    } catch (e) {
      threw = true;
      return e instanceof RangeError ? { code: 'command-too-complex', text: '' } : null;
    }
  };
  try {
    for (const r of ENV_S_READINGS) {
      if (r.runs === 'split' && !splitSeen) continue;
      if (r.runs === 'split-or-throw' && !splitSeen && !threw) continue;
      envSReading = r;
      // The #4432 exemption's read-only line (F3) is judged under this reading,
      // never under the reading that ran first: a split string can hold a
      // command that writes or runs a program where the unsplit reading saw `cat`.
      exemption.bashReadOnly = null;
      // The grammar scan runs third, in a reading whose two scans before it found
      // no block: it can only add a deny, and that reading already holds one.
      let blockedHere = false;
      for (const scan of [scanBashReading, spawnCheck, scanBashByGrammar]) {
        if (scan === scanBashByGrammar && blockedHere) continue;
        const block = attempt(() => scan(command));
        if (block === null) continue;
        blockedHere = true;
        if (block.code === 'secret-read' || block.code === 'debugger-cli-spawn' || !splitSeen) return { block, threw };
        if (held === null) held = block;
      }
      if (splitTooDeep) return { block: { code: 'split-string-too-deep', text: '' }, threw };
    }
    return { block: held, threw };
  } finally {
    envSReading = ENV_S_READINGS[1];
  }
}

// readBashReadings, then once more with bash 5.3's function substitutions read when it met one and found nothing (#5518),
// on what is left of the same budget.
function scanBashReadings(command, budget = MAX_SCAN_CHARACTERS, separatorBudget = MAX_SCAN_SEPARATORS, spawnCheck = scanDebuggerSpawn) {
  setCommandBudget(budget, separatorBudget);
  return readWithFunsubs(command, spawnCheck);
}

// Runs `run` and then gives the command's budgets back as they were.
function keepingBudgets(run) {
  const size = [budgetSize, separatorSize, workLimit, overflowedTexts];
  const left = [scanBudget, readerSteps, separatorSteps, readerSpent, scanSpent, commandWork, helperSteps];
  try {
    return run();
  } finally {
    [budgetSize, separatorSize, workLimit, overflowedTexts] = size;
    [scanBudget, readerSteps, separatorSteps, readerSpent, scanSpent, commandWork, helperSteps] = left;
  }
}

// #7978: the fills of one judged command: what each text became, and what is left of the one budget they all spend
// (the commands, scripts and readings together), apart from the budgets of the scans. null outside judgeBashCommand,
// and then nothing is filled.
let fills = null;

// The module state that code under fillPrintedSpans reads or notes. A fill runs under the state the module starts
// with (the plain bash reading, `env -S` split) and gives back the state it found, so its text depends on the text and
// the escape reading alone, and it leaves no trace on the readings (underFirstState). A new flag that a fill can reach
// goes into this list: the state is read, set and first taken from it, and the tests set each flag by its name.
const flag = (get, set) => ({ get, set });
const STATE_FLAGS = {
  arithmeticReading: flag(() => arithmeticReading, (v) => { arithmeticReading = v; }),
  asBefore: flag(() => asBefore, (v) => { asBefore = v; }),
  bracesSpliced: flag(() => bracesSpliced, (v) => { bracesSpliced = v; }),
  closeByCount: flag(() => closeByCount, (v) => { closeByCount = v; }),
  crIsWhitespace: flag(() => crIsWhitespace, (v) => { crIsWhitespace = v; }),
  dollarDollarIsAWord: flag(() => dollarDollarIsAWord, (v) => { dollarDollarIsAWord = v; }),
  dollarRunsBlind: flag(() => dollarRunsBlind, (v) => { dollarRunsBlind = v; }),
  envDashAfterEnd: flag(() => envDashAfterEnd, (v) => { envDashAfterEnd = v; }),
  envSReading: flag(() => envSReading, (v) => { envSReading = v; }),
  furtherReading: flag(() => furtherReading, (v) => { furtherReading = v; }),
  funsubs: flag(() => funsubs, (v) => { funsubs = v; }),
  grammarHandover: flag(() => grammarHandover, (v) => { grammarHandover = v; }),
  heredocBodiesSkippedInSpans: flag(() => heredocBodiesSkippedInSpans, (v) => { heredocBodiesSkippedInSpans = v; }),
  heredocBraceTags: flag(() => heredocBraceTags, (v) => { heredocBraceTags = v; }),
  heredocJoinsLines: flag(() => heredocJoinsLines, (v) => { heredocJoinsLines = v; }),
  heredocLinesJoined: flag(() => heredocLinesJoined, (v) => { heredocLinesJoined = v; }),
  heredocPrefixEnds: flag(() => heredocPrefixEnds, (v) => { heredocPrefixEnds = v; }),
  heredocTagsAsWords: flag(() => heredocTagsAsWords, (v) => { heredocTagsAsWords = v; }),
  namedFdBeforeAmp: flag(() => namedFdBeforeAmp, (v) => { namedFdBeforeAmp = v; }),
  orphanBodies: flag(() => orphanBodies, (v) => { orphanBodies = v; }),
  subscriptJoins: flag(() => subscriptJoins, (v) => { subscriptJoins = v; }),
  tokenizingSpanBody: flag(() => tokenizingSpanBody, (v) => { tokenizingSpanBody = v; }),
  zshGrouping: flag(() => zshGrouping, (v) => { zshGrouping = v; }),
  shellSpans: flag(() => shellSpans, (v) => { shellSpans = v; }),
  probeBudget: flag(() => probeBudget, (v) => { probeBudget = v; }),
  orphanHeredocs: flag(() => orphanHeredocs, (v) => { orphanHeredocs = v; }),
  orphanQueued: flag(() => orphanQueued, (v) => { orphanQueued = v; }),
  splitSeen: flag(() => splitSeen, (v) => { splitSeen = v; }),
  splitTooDeep: flag(() => splitTooDeep, (v) => { splitTooDeep = v; }),
  envDashAfterEndSeen: flag(() => envDashAfterEndSeen, (v) => { envDashAfterEndSeen = v; }),
  funsubSeen: flag(() => funsubSeen, (v) => { funsubSeen = v; }),
  braceTagRead: flag(() => braceTagRead, (v) => { braceTagRead = v; }),
  braceWordSeen: flag(() => braceWordSeen, (v) => { braceWordSeen = v; }),
  braceZshSeen: flag(() => braceZshSeen, (v) => { braceZshSeen = v; }),
  namedFdAmpSeen: flag(() => namedFdAmpSeen, (v) => { namedFdAmpSeen = v; }),
  joinCandidate: flag(() => joinCandidate, (v) => { joinCandidate = v; }),
  dollarRunChoiceSeen: flag(() => dollarRunChoiceSeen, (v) => { dollarRunChoiceSeen = v; }),
  spanSeen: flag(() => spanSeen, (v) => { spanSeen = v; }),
  spanReaderSteps: flag(() => spanReaderSteps, (v) => { spanReaderSteps = v; }),
  grammarHanded: flag(() => grammarHanded, (v) => { grammarHanded = v; }),
  scanLimit: flag(() => scanLimit, (v) => { scanLimit = v; }),
  assignedLiterals: flag(() => assignedLiterals, (v) => { assignedLiterals = v; }),
  assignedRefs: flag(() => assignedRefs, (v) => { assignedRefs = v; }),
  bashReadOnly: flag(() => exemption.bashReadOnly, (v) => { exemption.bashReadOnly = v; }),
  firstBraceTexts: flag(() => [...firstBraceTexts], (v) => {
    firstBraceTexts.clear();
    for (const text of v) firstBraceTexts.add(text);
  }),
};

const STATE_LIST = Object.values(STATE_FLAGS);
const readingState = () => STATE_LIST.map(({ get }) => get());
function setReadingState(state) {
  for (let i = 0; i < STATE_LIST.length; i++) STATE_LIST[i].set(state[i]);
}
const FIRST_STATE = Object.freeze(readingState());

// `run` under the first state; then the state found is back.
function underFirstState(run) {
  const found = readingState();
  setReadingState(FIRST_STATE);
  // What a fill may add to is made new, so that the first state stays as it was.
  orphanHeredocs = [];
  assignedLiterals = new Map();
  try {
    return run();
  } finally {
    setReadingState(found);
  }
}

function filled(text, variant) {
  const key = `${variant}${text}`;
  let out = fills.texts.get(key);
  if (out !== undefined) return out;
  if (!fills.spent) {
    keepingBudgets(() => {
      setCommandBudget();
      [scanBudget, readerSteps, separatorSteps] = fills.left;
      try {
        out = underFirstState(() => fillPrintedSpans(text, variant));
      } catch (e) {
        fills.spent = unfinishedBy(e);
        throw e;
      } finally {
        fills.left = [scanBudget, readerSteps, separatorSteps];
      }
    });
    fills.texts.set(key, out);
    return out;
  }
  throw SCAN_BUDGET_SPENT;
}

const newFills = () => ({ texts: new Map(), left: [MAX_SCAN_CHARACTERS, MAX_SCAN_CHARACTERS, MAX_SCAN_SEPARATORS], spent: false });

// For the tests: what `text` becomes when it is filled with nothing judged before.
function fillAfresh(text, variant) {
  fills = newFills();
  try {
    return filled(text, variant);
  } finally {
    fills = null;
  }
}

// #7977: the shell forms that the readings above do not read with certainty. Each is found in the command as written,
// by a pattern or a loop whose work grows with the length. The guard does not follow them: a command that holds one and
// names a protected file (mentionedSecret) is refused as `shell-form-unread`.
const ARITHMETIC_RE = /\(\(|\$\[/;
const QUOTED_FUNSUB_RE = /'[^']*\$\{[\s|]/;
const SPLIT_HEREDOC_RE = /<(?:\\\n)+</;
// The delimiter may hold a quoted or an escaped blank before the backquote.
const BACKQUOTE_TAG_RE = /(?<!<)<<(?!<)-?[ \t]*(?:[^\s;&|<>()`'"\\]|\\[^\n`]|\\(?=`)|'[^'\n]*'|"[^"\n]*")*`/;
// The escapes of `$'…'` that give a carriage return or a `<`.
const MADE_BY_ESCAPE_RE = /<<|\\(?:r|x0?[dD]|x3[cC]|x\{0*(?:[dD]|3[cC])\}|0?15|0?74|[uU]0*(?:[dD]|3[cC])|c[mM])/;
const DUPLICATE_RE = /[<>]&|&>\|/g; // `&>|` is the zsh form that also overwrites
// `>& word` as the last part of its command, for a plain literal word, in quotes or not: no `$`, glob, `~` or `\`. A
// `2>/dev/null` or `2>&1` may follow it, and a single `&`. A pipe after it is not such an end: zsh then writes to the
// file and to the pipe.
const FILE_WORD_RE = /[ \t]*(?:(["'])([A-Za-z0-9_./-]+)\1|([A-Za-z0-9_./-]+))(?=(?:[ \t]*2>(?:\/dev\/null|&1))?[ \t]*(?:$|;|&&|\|\||\)|\n|&(?![&>|])))/y;
// A device or a process file by a path that starts at `/`, `./` or `../`.
const DEVICE_PATH_RE = /^\.{0,2}\/(?:.*\/)?(?:dev|proc)\//;
const DESCRIPTOR_RE = /[ \t]*(?:\d+-?|-)/y;
const ENTITY_RE = /(?:[A-Za-z][A-Za-z0-9]+|#x?[0-9a-fA-F]+);/y;
const WORD_END_RE = /$|[\s;&|()<>`}\]]/y;
const POINT_BEFORE_QUOTE_RE = /(?:[,.:]+(?=\\?["']))?/y;
const QUOTE_RE = /\\?["']/y;

// Whether `>&` at `at` writes to a plain file name that ends its command and is not protected. Digits are a descriptor.
const writesPlainFile = (command, at) => {
  FILE_WORD_RE.lastIndex = at;
  const found = FILE_WORD_RE.exec(command);
  const word = found?.[2] ?? found?.[3];
  if (word === undefined || /^\d+-?$/.test(word) || word.split('/').includes('..') || namesSecretOperand(word)) return false;
  return word === '/dev/null' || !DEVICE_PATH_RE.test(word);
};

const matchesAt = (re, text, at) => {
  re.lastIndex = at;
  return re.test(text);
};

// `>&` or `<&` before a word that is not a plain descriptor. After the descriptor, each kind of quote (`'`, `"`, `\'`,
// `\"`) is taken one time, as the end of a script that is quoted. An HTML entity (`>&lt;`) is text.
function duplicatesAWord(written) {
  // `'\''`, a quote inside a single-quoted script, is one escaped quote.
  const command = written.replaceAll("'\\''", "\\'");
  for (const found of command.matchAll(DUPLICATE_RE)) {
    if (found[0] === '&>|') return true;
    const at = found.index + 2;
    if (found[0] === '>&' && (matchesAt(ENTITY_RE, command, at) || writesPlainFile(command, at))) continue;
    if (!matchesAt(DESCRIPTOR_RE, command, at)) return true;
    let end = DESCRIPTOR_RE.lastIndex;
    if (matchesAt(POINT_BEFORE_QUOTE_RE, command, end)) end = POINT_BEFORE_QUOTE_RE.lastIndex;
    const taken = new Set();
    while (matchesAt(QUOTE_RE, command, end)) {
      const quote = command.slice(end, QUOTE_RE.lastIndex);
      if (taken.has(quote)) break;
      taken.add(quote);
      end += quote.length;
    }
    if (!matchesAt(WORD_END_RE, command, end)) return true;
  }
  return false;
}

// One shell word from `at`, blanks first: the word as written and where it ends.
function wordAt(command, at) {
  let i = at;
  while (command[i] === ' ' || command[i] === '\t') i++;
  const from = i;
  let quote = '';
  for (; i < command.length; i++) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'") i++;
    else if (quote !== '') quote = ch === quote ? '' : quote;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (/[\s;&|<>()]/.test(ch)) break;
  }
  return [command.slice(from, i), i];
}

// The string that the command `env` splits (`-S`, `--split-string`), with escapes that make a carriage return or a
// here-document. An option with the same letter of another command is not this form.
const ENV_WORD_RE = /[;&|()\n`]|[^ \t;&|()<>\n`]+/g;
const SPLIT_OPTION_RE = /^["']?(?:-[A-Za-z0-9]*S|--s[a-z-]*=?)/;
function envSplitMakesText(command) {
  let env = false;
  let read = 0;
  for (const { 0: word, index } of command.matchAll(ENV_WORD_RE)) {
    if (index < read) continue;
    if (/^[;&|()\n`]$/.test(word)) {
      env = false;
    } else if (!env) {
      env = /(?:^|\/)env$/.test(word.replace(/["'\\]/g, ''));
    } else {
      const option = SPLIT_OPTION_RE.exec(word);
      if (option === null) continue;
      const [text, end] = wordAt(command, index + option[0].length);
      if (text.includes('\\r') || (text.includes('<<') && text.includes('\\n'))) return true;
      [env, read] = [false, end];
    }
  }
  return false;
}

// The places where a single-quoted string closes, as far as the command from its start holds only plain text and
// plain strings.
const PLAIN_PART_RE = /'[^']*'|"[^"\\`$]*"|[^'"\\#`<$]+/y;
function closingQuotes(command) {
  const closing = new Set();
  PLAIN_PART_RE.lastIndex = 0;
  for (let found = PLAIN_PART_RE.exec(command); found !== null; found = PLAIN_PART_RE.exec(command)) {
    if (found[0][0] === "'") closing.add(PLAIN_PART_RE.lastIndex - 1);
  }
  return closing;
}

// A `$'…'` word whose escapes make a carriage return or a here-document. The command comes without its text where the
// closed grammar (readStrict) reads it, and else in full, so each `$'` is read.
function escapesMakeText(command) {
  const closing = closingQuotes(command);
  for (const found of command.matchAll(/\$'/g)) {
    // `'^$'`: the quote closes a string that is open there.
    if (closing.has(found.index + 1)) continue;
    let end = found.index + 2;
    while (end < command.length && command[end] !== "'") end += command[end] === '\\' ? 2 : 1;
    if (MADE_BY_ESCAPE_RE.test(command.slice(found.index + 2, end))) return true;
  }
  return false;
}

// A here-document that is opened in a substitution inside `${…}`.
function heredocInParameter(command) {
  let depth = 0;
  let quote = '';
  let substitution = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (depth === 0) {
      if (ch === '$' && command[i + 1] === '{') {
        [depth, quote, substitution] = [1, '', false];
        i++;
      }
    } else if (ch === '\\' && command[i + 1] !== '\n') {
      i++;
    } else if (ch === "'" || ch === '"') {
      if (quote === ch) quote = '';
      else if (quote === '') quote = ch;
    } else if (ch === '{' && quote === '') {
      depth++;
    } else if (ch === '}' && quote === '') {
      depth--;
    } else if (ch === '`' || ((ch === '$' || ch === '<' || ch === '>') && command[i + 1] === '(')) {
      substitution = true;
    } else if (substitution && ch === '<') {
      let next = i + 1;
      while (command[next] === '\\' && command[next + 1] === '\n') next += 2;
      if (command[next] !== '<') continue;
      if (command[next + 1] !== '<') return true;
      i = next + 1; // a here-string
    }
  }
  return false;
}

// The command without its text, or null. It reads the whole command from its start with a closed grammar: plain words,
// plain strings, `;`, `&&`, `||`, newline, redirects with a plain word, one here-document on a line with a quoted plain
// delimiter, and `"$(cat <<'TAG' … TAG)"`. Any other character or form gives null, a pipe too. Text is left out only
// where each command of the line is in the closed lists below; else the forms are looked for in the full text.
const STRICT_RE = /([ \t]+)|(\n)|(&&|\|\||;)|(2>&1|2>>|2>|>&|>>|>|<<)|('[^']*'|"[^"$`\\!]*")|([A-Za-z0-9_./:=,@%+-]+)/y;
const CAT_STRING_RE = /"\$\(cat <<'([A-Za-z0-9_]+)'\n/y;
const PLAIN_WORD_RE = /^[A-Za-z0-9_./:=,@%+-]+$/;
const DELIMITER_RE = /[ \t]*(?:'([A-Za-z0-9_]+)'|"([A-Za-z0-9_]+)")(?![^ \t\n;&|<>])/y;
// The options of a command with text. None starts a program or an editor.
const GIT_TEXT_OPTIONS = { valued: new Set(['-m', '--message', '-am']), flags: new Set(['-a', '-q']) };
const GIT_COMMIT_OPTIONS = { valued: GIT_TEXT_OPTIONS.valued, flags: new Set(['-a', '-q', '-s', '--signoff', '--no-verify']) };
const GH_TEXT_OPTIONS = {
  valued: new Set(['-t', '--title', '-b', '--body', '-B', '--base', '-H', '--head', '-l', '--label', '-R', '--repo']),
  flags: new Set(['--draft']),
};
// The commands that take plain words only.
const WORD_COMMANDS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'make', 'cargo', 'go', 'node', 'python3', 'tsc', 'eslint',
  'pytest', 'ls', 'cd', 'mkdir', 'true', 'test']);
const GIT_WORD_SUBCOMMANDS = new Set(['add', 'status', 'diff', 'log', 'show', 'push', 'pull', 'fetch', 'checkout', 'switch', 'branch']);
// git also takes a long option by a shortened name, so only these are permitted, as written.
const GIT_LONG_OPTIONS = new Set(['--', '--all', '--cached', '--staged', '--stat', '--name-only', '--oneline', '--short',
  '--porcelain', '--set-upstream', '--force-with-lease', '--tags', '--prune', '--ff-only', '--rebase']);

function hasListedOptions(args, { valued, flags }) {
  for (let k = 0; k < args.length; k++) {
    if (valued.has(args[k])) k++;
    else if (args[k].startsWith('-') && !flags.has(args[k])) return false;
  }
  return true;
}

// A command that may take text, and runs none of it.
function isTextCommand({ args: [name, ...rest], heredoc, toFile }) {
  if (name === 'echo') return true;
  // zsh evaluates a subscript in an argument of printf.
  if (name === 'printf') return !rest.some((a) => a.includes('['));
  if (name === 'cat') return rest.length === 0 && heredoc && toFile;
  if (name === 'git') {
    return /^(?:commit|tag|notes)$/.test(rest[0])
      && hasListedOptions(rest.slice(1), rest[0] === 'commit' ? GIT_COMMIT_OPTIONS : GIT_TEXT_OPTIONS);
  }
  return name === 'gh' && /^(?:pr|issue)$/.test(rest[0]) && /^(?:create|edit|comment)$/.test(rest[1])
    && hasListedOptions(rest.slice(2), GH_TEXT_OPTIONS);
}

function isWordCommand({ args: [name, ...rest], text }) {
  if (text) return false;
  if (name !== 'git') return WORD_COMMANDS.has(name);
  return GIT_WORD_SUBCOMMANDS.has(rest[0]) && rest.every((a) => !a.startsWith('--') || GIT_LONG_OPTIONS.has(a));
}

// Whether the line of these commands is in the closed list.
function isListedLine(commands) {
  const names = commands.map((c) => c.args[0]);
  // A line with git or gh writes no file, which could be their configuration or a hook.
  if (commands.some((c) => c.toFile) && names.some((name) => name === 'git' || name === 'gh')) return false;
  // After the heredoc string, no other command with text.
  const string = commands.findIndex((c) => c.substituted);
  if (string >= 0 && commands.slice(string + 1).some((c) => c.text)) return false;
  // After a command with text, no command that could run a file of that text.
  const first = commands.findIndex((c) => c.text);
  if (first >= 0 && names.slice(first + 1).some((name) => name !== 'git' && name !== 'gh' && name !== 'echo')) return false;
  return commands.every((c) => (isTextCommand(c) || isWordCommand(c))
    && (!c.substituted || c.args[0] === 'gh' || (c.args[0] === 'git' && c.args[1] === 'commit')));
}

// bash 3.2 can end `"$(cat <<'TAG'` early at a `)` of the body, and run the rest. Only a body that passes one of two
// rules, both tried in bash 3.2, is text. 'balanced': no quote, backslash, backquote or `$`, and parentheses that pair
// by a count that never goes below zero. 'open': no `)` at all; a quote in such a body changes how bash 3.2 reads the
// quoted text after it, so none may follow on the line. Returns the rule that the body passes, or null.
function heredocStringRule(body) {
  if (!/["'\\`$]/.test(body)) {
    let depth = 0;
    for (const [paren] of body.matchAll(/[()]/g)) {
      depth += paren === '(' ? 1 : -1;
      if (depth < 0) break;
    }
    if (depth === 0) return 'balanced';
  }
  return body.includes(')') ? null : 'open';
}

// The `"$(cat <<'TAG'` … `TAG` `)"` that starts at `at`: undefined where there is none, and null where it is not that
// form to its end or its body passes no rule. The body ends at the first line that is exactly the delimiter.
function catStringAt(command, at) {
  CAT_STRING_RE.lastIndex = at;
  const tag = CAT_STRING_RE.exec(command)?.[1];
  if (tag === undefined) return undefined;
  const end = command.indexOf(`\n${tag}\n`, CAT_STRING_RE.lastIndex - 1);
  if (end < 0 || !command.startsWith(')"', end + tag.length + 2)) return null;
  const rule = heredocStringRule(command.slice(CAT_STRING_RE.lastIndex, end + 1));
  return rule === null ? null : { end: end + tag.length + 4, rule };
}

function readStrict(command) {
  const out = [];
  const commands = [];
  let current = null;
  let redirect = '';
  let delimiter = null;
  let glued = false; // the token before is a word or a string
  let open = false; // a heredoc string with an 'open' body is before this point
  let i = 0;
  while (i < command.length) {
    const cat = catStringAt(command, i);
    if (cat !== undefined) {
      if (cat === null || open || glued || redirect !== '' || current === null) return null;
      current.args.push('');
      current.text = current.substituted = glued = true;
      open = cat.rule === 'open';
      out.push("''");
      i = cat.end;
      continue;
    }
    STRICT_RE.lastIndex = i;
    const found = STRICT_RE.exec(command);
    if (found === null) return null;
    i = STRICT_RE.lastIndex;
    const [token, blank, newline, separator, operator, string, word] = found;
    const value = string === undefined ? word : string.slice(1, -1);
    if (open && (string !== undefined || token === '<<')) return null;
    if (glued && value !== undefined) return null;
    glued = value !== undefined;
    if (blank !== undefined) {
      out.push(token);
    } else if (newline !== undefined || separator !== undefined) {
      if (redirect !== '') return null;
      out.push(token);
      current = null;
      if (newline !== undefined && delimiter !== null) {
        // The body ends at a line that is exactly the delimiter.
        const end = `\n${delimiter}`;
        let at = command.indexOf(`${end}\n`, i - 1);
        if (at === -1 && command.endsWith(end) && command.length - end.length >= i - 1) at = command.length - end.length;
        if (at === -1) return null;
        i = at + end.length + 1;
        delimiter = null;
      }
    } else if (operator !== undefined) {
      if (redirect !== '' || current === null) return null;
      out.push(token);
      if (token === '<<') {
        DELIMITER_RE.lastIndex = i;
        const tag = DELIMITER_RE.exec(command);
        if (tag === null || delimiter !== null) return null;
        delimiter = tag[1] ?? tag[2];
        current.text = current.heredoc = true;
        out.push(tag[0]);
        i = DELIMITER_RE.lastIndex;
      } else if (token !== '2>&1') {
        redirect = token;
      }
    } else if (redirect !== '') {
      if (!PLAIN_WORD_RE.test(value)) return null;
      // After `>&` digits are a descriptor, and only 1 and 2 are left alone. After `>` they are a file.
      if (redirect === '>&' && /^\d+$/.test(value)) {
        if (value !== '1' && value !== '2') return null;
      } else if (value !== '/dev/null') current.toFile = true;
      out.push(token);
      redirect = '';
    } else {
      if (current === null) {
        // A command starts with a plain word that is no assignment.
        if (string !== undefined || word.includes('=')) return null;
        current = { args: [], text: false, heredoc: false, substituted: false, toFile: false };
        commands.push(current);
      }
      current.args.push(value);
      if (string === undefined) {
        out.push(token);
      } else {
        current.text = true;
        out.push("''");
      }
    }
  }
  if (redirect !== '' || delimiter !== null) return null;
  return isListedLine(commands) ? out.join('') : null;
}

const UNREAD_FORMS = [
  ['a function substitution between single quotes in arithmetic', ({ code, joined }) => ARITHMETIC_RE.test(code) && QUOTED_FUNSUB_RE.test(joined)],
  ["'>&' or '<&' before a word that is not a plain descriptor", ({ code }) => duplicatesAWord(code)],
  ["escapes of $'…' or env -S that make a carriage return or a here-document",
    ({ code, joined }) => escapesMakeText(code.replaceAll("'\\''", "'")) || envSplitMakesText(joined)],
  ['a here-document in a substitution inside ${…}', ({ code }) => heredocInParameter(code)],
  ["a '<<' operator that a continued line splits", ({ command }) => SPLIT_HEREDOC_RE.test(command)],
  ['a backquote in the delimiter of a here-document', ({ code }) => BACKQUOTE_TAG_RE.test(code)],
];

// What may stand before a substitution where a command starts, beside the wrappers and assignments that resolveCommand
// knows: a redirect, the words and the `case` pattern before a command, and a shell variable with its `-c`.
const REDIRECT_WORD_RE = /\d*(?:&>>?|>>|>&|<&|>\||>|<)[ \t]*[^ \t\n;&|()<>]*/g;
const CASE_PATTERN_RE = /\bcase[ \t]+(?:"[^"]*"|'[^']*'|[^ \t\n]+)[ \t]+in[ \t]+\(?[^ \t\n();]*\)/g;
const BEFORE_COMMAND_RE = /^(?:then|if|elif|else|while|until|do|!|trap|-c|-i|\$\{?(?:BASH|SHELL)\}?)$/;

// Whether the substitution that `text` ends with is where a command starts: what it prints is run. The words before it
// are read as written, with each assigned value covered, and with the quoted strings covered before the assigned
// values, so a quoted `=${` opens no value. Each reading is also done with the quoted strings covered.
function startsCommand(text) {
  const opened = text.replace(/["']?(?:\$\(|`)$/, '');
  // `x=$(` is the value of an assignment and `a$(` a part of a word, so no command starts there.
  if (!/(?:^|[ \t\n;&|({)])$/.test(opened)) return false;
  // The `(` or `{` of an assigned value does not start the command of the substitution.
  const cover = (part) => part.replace(/=(?:\$\{[^{}\n]*\}|\$\([^()\n]*\))/g, '=_');
  const reads = [opened, cover(opened), cover(opened.replace(QUOTED_OR_ESCAPED_RE, '_'))]
    .map((part) => part.replace(CASE_PATTERN_RE, ';').replace(REDIRECT_WORD_RE, ' '));
  return reads.flatMap((read) => [read, read.replace(QUOTED_OR_ESCAPED_RE, '_')]).some((read) => {
    const words = read.slice(Math.max(...[';', '&', '|', '\n', '(', '{'].map((c) => read.lastIndexOf(c))) + 1)
      .split(/[ \t]+/).filter(Boolean);
    let k = 0;
    while (k < words.length && BEFORE_COMMAND_RE.test(words[k])) k++;
    return k === words.length || resolveCommand(words.slice(k).map((word) => ({ text: word }))) === null;
  });
}

// A command that only keeps the text it is given, and a command line that may give its name another meaning.
const KEEPS_TEXT_RE = /(?:^|[;&|\n])[ \t]*(?:git (?:commit|tag)|gh (?:pr|issue) (?:create|edit|comment)) [^;&|\n]*$/;
const RENAMES_RE = /\([ \t]*\)[ \t\n]*\{|\b(?:alias|function)\b/;
// How far before a substitution its command is looked for.
const BEFORE_SPAN = 256;
// Each substitution is searched and read to its end, so this bounds how many times a character is read.
const MAX_SPAN_DEPTH = 128;

// A command that runs the text it is given, looked for in the command without quotes and backslashes.
const COMMAND_READER_RE = new RegExp(String.raw`(?:^|[^\w.-])(?:${SHELL_NAME}|eval)(?![\w.-])|\$\{?SHELL\b|(?:^|[^\w.-])(?:source|\.)[ \t]+(?:<\(|\/dev\/)`);
// A shell that the readings above do not know as the reader of a pipe: a version after its name, or `$SHELL`.
const OTHER_SHELL_RE = new RegExp(String.raw`(\|&?[ \t]*)["']?(?:(?=[a-z]+\d)${SHELL_NAME}|\$\{?SHELL\}?)["']?(?![\w.-])`, 'g');

// What a substitution prints is what a command runs, or a word of it. The scans read its body as commands and not as
// writers, so each body is read here as writers too, on what is left of the budget of the command. A literal text of a
// writer in it is refused when it is a protected name as a whole, and, where the output is run, when it reads one as
// the script of a here-document that a shell reads.
function readSubstitutions(command) {
  // The command around the substitutions tells whether a reader is in it.
  let around = '';
  let end = 0;
  const spans = [];
  let backquote = false;
  const open = []; // the ends of the substitutions around the next one
  for (const found of command.matchAll(/\$\(|`/g)) {
    const from = found.index + found[0].length;
    if (found[0] === '`') {
      backquote = !backquote;
      if (!backquote) continue;
    }
    while (open.length > 0 && open[open.length - 1] <= found.index) open.pop();
    if (open.length >= MAX_SPAN_DEPTH) throw SCAN_BUDGET_SPENT;
    const close = found[0] === '`' ? command.indexOf('`', from) : findParenClose(command, from);
    const to = close < 0 ? command.length : close;
    open.push(to);
    // Each body is charged as it is found, so the search for the next end stops with the budget.
    chargeReader(to - from);
    spans.push([from, to]);
    if (from >= end) {
      around += command.slice(end, from);
      end = to;
    }
  }
  around += command.slice(end);
  const hasReader = (text) => COMMAND_READER_RE.test(text.replace(/["'\\]/g, ''));
  const reader = hasReader(around);
  // The same length, with each quoted string covered, so a separator in quotes does not start a command.
  const bare = command.replace(QUOTED_OR_ESCAPED_RE, (quoted) => '_'.repeat(quoted.length));
  const renames = RENAMES_RE.test(bare);
  const holders = []; // the substitutions around this one, the nearest last
  for (const span of spans) {
    const [from, to] = span;
    while (holders.length > 0 && holders[holders.length - 1].to <= from) holders.pop();
    const holder = holders[holders.length - 1];
    // Read once for each substitution that holds another one; its length is charged above.
    if (holder !== undefined) holder.reader ??= hasReader(command.slice(holder.from, holder.to));
    const position = startsCommand(command.slice(Math.max(0, from - BEFORE_SPAN), from));
    // What the substitution gives is run where it starts a command, and else where the line or the substitution around
    // it has a reader, unless its own command keeps it. A substitution inside one that is run is run too.
    const before = holder === undefined ? bare.slice(Math.max(0, from - BEFORE_SPAN), from)
      : command.slice(Math.max(holder.from, from - BEFORE_SPAN), from).replace(QUOTED_OR_ESCAPED_RE, '_');
    const read = holder === undefined ? reader : holder.reader;
    const runs = position || holder?.runs === true || (read && (renames || !KEEPS_TEXT_RE.test(before)));
    holders.push({ from, to, runs });
    unreadWriters.fed = [];
    reconstructedProcsubs(command.slice(from, to), undefined, newScanContext());
    for (const text of unreadWriters.fed) {
      const word = text.trim(); // a whole name is one word
      if ((!/\s/.test(word) && namesSecretOperand(word)) || (runs && findSecretReadWithDefaults(text, 1, newScanContext()))) return true;
    }
  }
  return false;
}

function unreadShellForm(command) {
  const refuse = (text) => ({ code: 'shell-form-unread', text });
  const joined = command.replace(/\\\n/g, '');
  const reader = COMMAND_READER_RE.test(joined.replace(/["'\\]/g, ''));
  try {
    if (reader || joined.includes('<<')) {
      unreadWriters.substituted = true;
      if (readSubstitutions(joined)) {
        return refuse('a here-string or a here-document in a substitution that names a protected file');
      }
      unreadWriters.substituted = false;
    }
    const asBash = reader && !unreadWriters.join ? joined.replace(OTHER_SHELL_RE, '$1bash') : joined;
    if (asBash !== joined) reconstructedProcsubs(asBash, undefined, newScanContext());
  } catch (e) {
    if (!unfinishedBy(e)) throw e;
    return { code: 'command-too-complex', text: '' };
  } finally {
    unreadWriters.substituted = false;
  }
  if (unreadWriters.join && reader) return refuse('writers that give a shell the pieces of a protected name');
  const code = readStrict(command) ?? joined;
  const form = UNREAD_FORMS.find(([, found]) => found({ command, joined, code }));
  if (form === undefined) return null;
  exemption.bashReadOnly = null;
  // The name may be written with quotes or backslashes inside it.
  const named = mentionedSecret(command) ?? mentionedSecret(joined.replace(/["'\\]/g, ''));
  return named === null ? null : refuse(form[0]);
}

// #7978: the whole judgment of a Bash command, for the hook and the tests alike: the block or null, whether a scan
// threw, and the reader steps the fills took. The command as written gets the readings and the further reading, so it
// is answered as if no span were filled. Then each text it becomes with its printed spans filled gets both, on what
// the readings left of the command's budgets. A project exemption judges the command as written (exemption.bashLine).
function judgeBashCommand(command) {
  if (command.length > MAX_COMMAND_LENGTH) return { block: { code: 'command-too-large', text: '' }, threw: false, fillSteps: 0 };
  const line = exemption.bashLine;
  exemption.bashLine = command;
  printedSeen = false;
  printedTwoWays = false;
  unreadWriters.join = false;
  unreadWriters.shape = null;
  fills = newFills();
  try {
    const { block, threw } = judgeAsWrittenAndFilled(command);
    // A fill that found the budget spent leaves spans unjudged.
    const spent = block === null && fills.spent ? { code: 'command-too-complex', text: '' } : block;
    // #7977: only a command that nothing else refuses gets this code, so an older refusal keeps its reason.
    const unread = spent === null ? unreadShellForm(command) : spent;
    return { block: unread, threw, fillSteps: MAX_SCAN_CHARACTERS - fills.left[1], filledTexts: fills.texts };
  } finally {
    fills = null;
    exemption.bashLine = line;
  }
}

function judgeAsWrittenAndFilled(command) {
  const plain = scanBashReadings(command);
  if (plain.block !== null) return plain;
  const further = keepingBudgets(() => scanFurtherReading(command));
  if (further !== null) return { block: further, threw: plain.threw };
  let { threw } = plain;
  // A script that only a filled text shows may be the first to print in two ways, so the second is asked for last.
  for (const variant of [0, 1]) {
    if (variant === 1 && !printedTwoWays) break;
    let texts;
    try {
      texts = filled(command, variant);
    } catch (e) {
      if (!unfinishedBy(e)) throw e;
      return { block: { code: 'command-too-complex', text: '' }, threw };
    }
    // The first fill, then the second.
    for (const text of texts) {
      if (text === command && !printedSeen) continue;
      const read = underVariant(variant, () => readWithFunsubs(text, scanDebuggerSpawn));
      threw = threw || read.threw;
      if (read.block !== null) return { block: read.block, threw };
      const block = underVariant(variant, () => furtherWithFunsubs(text));
      if (block !== null) return { block, threw };
    }
  }
  return { block: null, threw };
}

function underVariant(variant, read) {
  printedVariant = variant;
  exemption.bashReadOnly = null;
  try {
    return read();
  } finally {
    printedVariant = null;
  }
}

function readWithFunsubs(command, spawnCheck) {
  funsubSeen = false;
  const plain = readBashReadings(command, spawnCheck);
  if (plain.block !== null || !funsubSeen) return plain;
  funsubs = { commands: new Map(), bodies: new Map() };
  try {
    const again = readBashReadings(command, spawnCheck);
    return { block: again.block, threw: plain.threw || again.threw };
  } finally {
    funsubs = null;
  }
}

// How long the hook waits for its stdin to close (#5784). Exported so the
// stdin-timer tests build their cells from it rather than repeat it.
const STDIN_TIMEOUT_MS = 3000;

// The PreToolUse entry. Tests load the scanners in-process (module.exports
// below); the hook body runs only when the file is executed as the hook.
function main() {
  let input = '';
  // A stdin that has not closed within STDIN_TIMEOUT_MS is a hook failure, not
  // a verdict on the payload, so it takes the declared crash policy (#5784)
  // rather than an unconditional allow. The timer is not reset by `data`: a
  // payload written in full whose stdin stays open is caught here too.
  const stdinTimeout = setTimeout(
    () => crashFor(GUARD_ERROR_CAUSE.STDIN_STALL, `stdin did not close within ${STDIN_TIMEOUT_MS / 1000} s`),
    STDIN_TIMEOUT_MS,
  );
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    clearTimeout(stdinTimeout);
    let tool = '';
    try {
      // #6982: a shell command run through another tool (lean-ctx ctx_shell/ctx_execute/ctx_call) is judged as Bash.
      const data = normalizeShellToolPayload(normalizeKimiPayload(JSON.parse(input)));

      // A null/primitive payload has nothing to guard — exit deliberately
      // rather than throwing into the fail-open catch below (#2595 class).
      if (data === null || typeof data !== 'object') {
        allow(undefined);
      }

      tool = bareToolName(data.tool_name);
      if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Bash') {
        allow(undefined);
      }
      if (!data.tool_input || typeof data.tool_input !== 'object') {
        allow(undefined);
      }

      // #4432: exemptions resolve against the payload cwd (as the context
      // monitor does), else the process cwd. Bash honors absolute paths only: a
      // relative word there is re-anchored by cd/find/xargs/git -C.
      exemption.root = typeof data.cwd === 'string' && data.cwd !== '' ? data.cwd : process.cwd();
      exemption.allowRelative = tool === 'Read' || tool === 'Grep';

      // Every payload field is read TYPED in a single statement (#2547 class):
      // `[]`/`{}` are truthy and a non-string degrades to '' here.
      if (tool === 'Read') {
        const filePath = typeof data.tool_input.file_path === 'string' ? data.tool_input.file_path : '';
        if (namesSecret(filePath)) emitBlock('secret-read', tool, filePath);
        allow(undefined);
      }

      if (tool === 'Grep') {
        const grepPath = typeof data.tool_input.path === 'string' ? data.tool_input.path
          : (typeof data.tool_input.file_path === 'string' ? data.tool_input.file_path : '');
        if (namesSecret(grepPath)) emitBlock('secret-read', tool, grepPath);
        const glob = typeof data.tool_input.glob === 'string' ? data.tool_input.glob : '';
        if (glob !== '') {
          const verdict = grepGlobVerdict(glob);
          if (verdict) emitBlock(verdict, tool, glob);
        }
        allow(undefined);
      }

      // Bash
      const command = typeof data.tool_input.command === 'string' ? data.tool_input.command : '';
      if (command === '') allow(undefined);
      const { block, threw } = judgeBashCommand(command);
      if (block !== null) emitBlock(block.code, tool, block.text, block.via);
      if (readingBug !== null) {
        process.stderr.write(`${JSON.stringify({ hook: 'gsd-secret-read-guard', code: DIAGNOSTIC.READING_FAILED, message: String(readingBug.message) })}\n`);
        // A reading that failed is a hook error the catch below never sees, so
        // it takes the host's crash policy too (#5784): the allow above by
        // default, a guard-error block when the host opted in.
        crashFor(GUARD_ERROR_CAUSE.READING_FAILED, 'a shell reading failed');
      }
      // An error in a scan that is not an overflow is a hook error that
      // scanBashReadings or scanFurtherReading caught before the catch below could
      // see it, so it takes the host's crash policy as that catch does (#5784).
      if (threw || furtherThrew) crashFor(GUARD_ERROR_CAUSE.HOOK_ERROR, 'internal error');
      allow(undefined);
    } catch (e) {
      // A stack overflow is a limit, not a bug: failing open on it allows a
      // read the check had not reached. findSecretRead turns its own into
      // `command-too-complex`, and scanBashReadings holds one the debugger-spawn
      // check throws as the same block. Any RangeError that still reaches this
      // catch is denied the same way. Any other error fails open — never block
      // valid tool calls due to hook errors — unless the host opted in to DENY;
      // ON_CRASH is declared at module top (#3911, #5784).
      if (e instanceof RangeError && tool === 'Bash') emitBlock('command-too-complex', tool, '');
      crashFor(GUARD_ERROR_CAUSE.HOOK_ERROR, 'internal error');
    }
  });
}

// The git scan's key sets and environment twins are exported so a parity
// test compares them with its own oracle (#5492), and scanWork gives the
// MAX_SCAN_WORK units one reading of a command spends, so the budget's
// boundary rows sit exactly at it.
module.exports = {
  allexportIn, heredocPrefixLineMayExist, isOptionCluster, withoutFinalNewlines, reconstructedProcsubs, stageScripts,
  braceWordInPlace, hereStringTargets, isLauncherWord, precedingOp, resolveCommand, skipShellKeywords, GROUPING_SEPS, SHELL_KEYWORDS,
  DIAGNOSTIC, decodeAnsiC, doubleQuoteEnd, findSecretRead, findSecretReadUnderOtherReadings, judgeBashCommand, fillAfresh, underFirstState,
  stateFlags: STATE_FLAGS, scanBashByGrammar, scanBashCommand, scanBashReadings, scanDebuggerSpawn, scanFurtherReading, tokenize, workSpent,
  MAX_SCAN_SEPARATORS, GUARD_ERROR_CAUSE, MAX_SCAN_CHARACTERS, PRINTED_WORD_COST, STDIN_TIMEOUT_MS, MAX_COMMAND_LENGTH, MAX_READER_DEPTH,
  spanReaderSteps: () => spanReaderSteps, stackRanOut, grepGlobVerdict, grepGlobSteps: () => grepGlobSteps,
  GIT_COMMAND_CONFIG_KEYS, GIT_BANG_COMMAND_CONFIG_KEYS, GIT_CREDENTIAL_HELPER_KEYS, GIT_ENV_CONFIG_KEYS, MAX_SCAN_WORK,
  scanWork(command) {
    const ctx = newScanContext();
    findSecretRead(command, 0, ctx);
    return ctx.work;
  },
};

if (require.main === module) main();

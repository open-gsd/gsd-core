'use strict';

/** gsd-secret-read-guard.js — part 5 of 5 (#7102); see gsd-secret-read-guard.test.cjs for the acceptance criteria. */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fc = require('fast-check');
const { runHook: runHookSeam } = require('./helpers/process-seam.cjs');
const {
  HOOK_PATH,
  ON_CRASH_ENV,
  hookEnv,
  runHook,
  read,
  grep,
  bash,
  PROPERTY_RUNS,
  SECRET,
  assertAllowed,
  assertBlocked,
} = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: Grep glob', () => {
  const blocks = ['.env*', '.env.*', '.env.prod*', '**/.env', '.{env,secrets}', '{.env.local,zzz.ts}', '.*', '*.*',
    '*.env*', '*.env', '*.local', '*.production', '.e*', '.s*', 'config/.env', '[.]env', '?env', '.env.p?oduction',
    // Case-insensitive glob selection.
    '.ENV*', '*.ENV', '.Env.*'];
  for (const g of blocks) {
    test(`blocks glob ${JSON.stringify(g)}`, () => {
      assertBlocked(runHook(grep({ glob: g })), g, { tool: 'Grep', path: g });
    });
  }
  const allows = ['*', '**', '**/*', '**/*.ts', '*.md', '*.ts', '*.test.cjs', 'src/**', '*.{ts,tsx}', '.gitignore', '.git*', 'package.json', '{*.ts,*.md}'];
  for (const g of allows) {
    test(`allows glob ${JSON.stringify(g)}`, () => {
      assertAllowed(runHook(grep({ glob: g })), g);
    });
  }
  test('denies a glob with more than 64 brace alternatives as glob-too-complex', () => {
    const alts = Array.from({ length: 65 }, (_, i) => `a${i}.ts`);
    const g = `{${alts.join(',')}}`;
    assertBlocked(runHook(grep({ glob: g })), '65 alts', { code: 'glob-too-complex', tool: 'Grep', path: g });
  });
  test('allows exactly 64 benign brace alternatives', () => {
    const alts = Array.from({ length: 64 }, (_, i) => `a${i}.ts`);
    assertAllowed(runHook(grep({ glob: `{${alts.join(',')}}` })), '64 alts');
  });
  test('treats malformed braces literally', () => {
    assertAllowed(runHook(grep({ glob: '{*.ts' })), 'unclosed');
    assertAllowed(runHook(grep({ glob: '{.env' })), 'unclosed, literal name {.env');
  });
  test('ignores a non-string glob', () => {
    assertAllowed(runHook(grep({ glob: ['.env'] })), 'array glob');
  });
});


describe('gsd-secret-read-guard: Kimi vocabulary', () => {
  test('blocks kimi_cli.tools.file:ReadFile with `path`', () => {
    const r = runHook({ tool_name: 'kimi_cli.tools.file:ReadFile', tool_input: { path: '/p/.env' } });
    assertBlocked(r, 'ReadFile', { tool: 'Read', path: '/p/.env' });
  });
  test('Kimi `path` wins over a spurious `file_path`', () => {
    const r = runHook({ tool_name: 'kimi_cli.tools.file:ReadFile', tool_input: { path: '/p/.env', file_path: 'README.md' } });
    assertBlocked(r, 'path authoritative', { tool: 'Read', path: '/p/.env' });
  });
  test('blocks kimi_cli.tools.shell:Shell with `command`', () => {
    const r = runHook({ tool_name: 'kimi_cli.tools.shell:Shell', tool_input: { command: 'cat .env' } });
    assertBlocked(r, 'Shell', { tool: 'Bash', path: '.env' });
  });
  test('blocks kimi_cli.tools.file:Grep with `path` (module prefix stripped)', () => {
    const r = runHook({ tool_name: 'kimi_cli.tools.file:Grep', tool_input: { path: '/p/.env' } });
    assertBlocked(r, 'Grep', { tool: 'Grep', path: '/p/.env' });
  });
});


describe('regressions: #4651 — trailing-dot normalization must not touch prose', () => {
  // Pins the header's "No whitespace trimming" guarantee for Bash PROSE:
  // trailing-alias normalization applies to file-path/operand classification
  // only, not to commit-message text, so leading/interior whitespace in a
  // commit message must still read as prose, not as a secret operand.
  test('allows a commit message mentioning .env', () => {
    assertAllowed(runHook(bash('git commit -m "fix: .env parsing"')), 'commit message');
  });
  test('allows a commit message with .env at the end of prose', () => {
    assertAllowed(runHook(bash('git commit -m "update .env"')), 'commit message 2');
  });
});


describe('gsd-secret-read-guard: scope and crash policy', () => {
  test('ignores other tools even when they name a secret file', () => {
    assertAllowed(runHook({ tool_name: 'Write', tool_input: { file_path: '.env', content: 'X=1' } }), 'Write');
    assertAllowed(runHook({ tool_name: 'Edit', tool_input: { file_path: '.env' } }), 'Edit');
    assertAllowed(runHook({ tool_name: 'Glob', tool_input: { pattern: '.env*' } }), 'Glob');
  });
  test('non-object payloads and a missing tool_name exit 0', () => {
    assertAllowed(runHook('null'), 'null');
    assertAllowed(runHook('"cat .env"'), 'string');
    assertAllowed(runHook('{}'), 'empty object');
    assertAllowed(runHook({ tool_input: { command: 'cat .env' } }), 'no tool_name');
  });
  test('malformed JSON fails OPEN (declared HOOK_ON_CRASH.ALLOW)', () => {
    const r = runHook('{not json');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '', 'the default crash path must emit nothing on stderr (#5784)');
  });
});


describe('gsd-secret-read-guard: host opt-in to deny on its own failure (#5784)', () => {
  // Claude Code's `onFailure: "block"` denies when a hook fails to start, times
  // out or exits with an unexpected code; it cannot see a failure this hook
  // catches and exits 0 on. GSD_SECRET_READ_GUARD_ON_CRASH=deny lets a host
  // route those failures, the outer catch, a failed reading and the stdin
  // timer, through the #3911 crash() seam as DENY. Unset, or any other value,
  // keeps ALLOW. The
  // stdin-timer cells need a held-open pipe, a raw child process, so they live
  // in tests/gsd-secret-read-guard-stdin-timer.test.cjs.
  const DENY_ENV = { [ON_CRASH_ENV]: 'deny' };
  const MALFORMED = '{not json';

  // A guard-error deny writes the plain reason to stderr, as the scan's own
  // codes do (crash() forwards the hook's stderrPayload on DENY). The payload
  // carries no tool or path, so assertBlocked does not fit.
  function assertGuardError(r, label, cause) {
    assert.equal(r.status, 2, `${label}: expected block (exit 2), got exit ${r.status}; stdout=${r.stdout}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block', label);
    assert.equal(out.code, 'guard-error', `${label}: code`);
    assert.equal(out.cause, cause, `${label}: cause`);
    assert.equal(typeof out.reason, 'string');
    assert.ok(out.reason.length > 0, `${label}: reason present`);
    assert.equal(r.stderr, out.reason, `${label}: stderr must carry the plain reason string (crash stderrPayload)`);
    return out;
  }

  test('the guard-error causes are exactly the three failure paths', () => {
    const { GUARD_ERROR_CAUSE } = require(HOOK_PATH);
    assert.ok(Object.isFrozen(GUARD_ERROR_CAUSE));
    assert.deepEqual(Object.keys(GUARD_ERROR_CAUSE).sort(), ['HOOK_ERROR', 'READING_FAILED', 'STDIN_STALL']);
    // The values are a public contract: the fail-closed how-to tells hosts to match on them.
    assert.deepEqual({ ...GUARD_ERROR_CAUSE }, { HOOK_ERROR: 'hook-error', READING_FAILED: 'reading-failed', STDIN_STALL: 'stdin-stall' });
  });

  test('opted in: malformed JSON (the outer catch) blocks as guard-error', () => {
    const { GUARD_ERROR_CAUSE } = require(HOOK_PATH);
    assertGuardError(runHook(MALFORMED, { env: DENY_ENV }), 'crash', GUARD_ERROR_CAUSE.HOOK_ERROR);
  });

  test('opted in: a command nested deep enough to overflow the stack is still command-too-complex', () => {
    // An overflow is a limit, not a hook error (#5255): it is denied as
    // command-too-complex whatever the host chose, never as guard-error. The
    // last shape also overflows the debugger-spawn scan, which unwraps
    // `timeout`; the secret scan reports the overflow first.
    const deep = (n) => '"$('.repeat(n);
    for (const [label, cmd] of [
      ['a read, then 300,000 levels', `cat ${'.e' + 'nv'}; ${deep(300000)}`],
      ['300,000 levels', `echo ${deep(300000)}`],
      ['a debugger spawn, then 100,000 levels', `timeout 5 bash -c 'claude --agent gsd-debugger; echo ${deep(100000)}'`],
    ]) {
      assertBlocked(runHook(bash(cmd), { env: DENY_ENV }), label, { code: 'command-too-complex', tool: 'Bash', path: '' });
    }
  });

  test('opted in: a body nested past MAX_NESTING_DEPTH is still nesting-too-deep', () => {
    // nesting-too-deep (#6136) is a limit the scan reports, as an overflow is,
    // not a hook error, so the opt-in leaves it as it is, read or not; at the
    // limit the body is scanned as without the opt-in.
    const layers = (inner, n) => (n === 0 ? inner : layers(`bash -c ${JSON.stringify(inner)}`, n - 1));
    const secret = '.e' + 'nv';
    assertBlocked(runHook(bash(layers(`cat ${secret}`, 3)), { env: DENY_ENV }), 'a read, 3 layers', { tool: 'Bash', path: secret });
    assertAllowed(runHook(bash(layers('echo ok', 3)), { env: DENY_ENV }), 'a benign body, 3 layers');
    for (const n of [4, 10]) {
      assertBlocked(runHook(bash(layers(`cat ${secret}`, n)), { env: DENY_ENV }), `a read, ${n} layers`, { code: 'nesting-too-deep', tool: 'Bash' });
      assertBlocked(runHook(bash(layers('echo ok', n)), { env: DENY_ENV }), `a benign body, ${n} layers`, { code: 'nesting-too-deep', tool: 'Bash' });
    }
  });

  // The fixture makes the `$'…'` decoders throw on a span holding FAULT, a bug
  // in one reading that the readings' own catch records (readingBug) rather
  // than letting it reach the outer catch.
  const THROWING_DECODER = path.join(__dirname, 'fixtures', 'secret-read-guard-throwing-decoder.cjs');
  const FAULTY_READING = String.raw`echo $'\x41FAULT'; ls`;
  const runFaulty = (extraEnv) => runHook(bash(FAULTY_READING), { env: { NODE_OPTIONS: `--require ${THROWING_DECODER}`, ...extraEnv } });

  test('opted in: a reading that fails blocks as guard-error, after its diagnostic', () => {
    const r = runFaulty(DENY_ENV);
    assert.equal(r.status, 2, `expected block (exit 2), got exit ${r.status}; stdout=${r.stdout}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.equal(out.code, 'guard-error');
    const newline = r.stderr.indexOf('\n');
    const { DIAGNOSTIC, GUARD_ERROR_CAUSE } = require(HOOK_PATH);
    assert.deepEqual(JSON.parse(r.stderr.slice(0, newline)), { hook: 'gsd-secret-read-guard', code: DIAGNOSTIC.READING_FAILED, message: 'decoder bug' });
    assert.equal(r.stderr.slice(newline + 1), out.reason, 'the diagnostic line, then the plain reason');
    // The failed reading names its own cause, so a host can tell it from a
    // crash, whose cause is the outer catch's.
    assert.equal(out.cause, GUARD_ERROR_CAUSE.READING_FAILED, 'cause');
    assertGuardError(runHook(MALFORMED, { env: DENY_ENV }), 'crash', GUARD_ERROR_CAUSE.HOOK_ERROR);
  });

  test('unset: the same failed reading is allowed, and its diagnostic is still written', () => {
    const r = runFaulty({});
    assertAllowed(r, 'a faulty reading, no read');
    const { DIAGNOSTIC } = require(HOOK_PATH);
    assert.deepEqual(JSON.parse(r.stderr), { hook: 'gsd-secret-read-guard', code: DIAGNOSTIC.READING_FAILED, message: 'decoder bug' });
  });

  // The outer catch keeps a stack overflow on a Bash command as
  // command-too-complex before the crash policy runs. Every overflowing
  // command is denied by the scan first, so this fixture raises a real
  // RangeError after both scans: the failed reading's message overflows when
  // main() reads it for the diagnostic line.
  const OVERFLOWING_ERROR = path.join(__dirname, 'fixtures', 'secret-read-guard-overflowing-reading-error.cjs');
  const runOverflowAfterScans = (extraEnv) => runHook(bash(String.raw`echo $'\x41OVERFLOW'; ls`),
    { env: { NODE_OPTIONS: `--require ${OVERFLOWING_ERROR}`, ...extraEnv } });

  test('opted in: a stack overflow after the scans is still command-too-complex, not guard-error', () => {
    assertBlocked(runOverflowAfterScans(DENY_ENV), 'overflow after the scans, opted in', { code: 'command-too-complex', tool: 'Bash', path: '' });
  });

  test('unset: the same overflow after the scans is command-too-complex', () => {
    assertBlocked(runOverflowAfterScans({}), 'overflow after the scans, unset', { code: 'command-too-complex', tool: 'Bash', path: '' });
  });

  // Only a RangeError, which the hook reads as a limit such as a stack
  // overflow, is kept as command-too-complex: any other error on a Bash
  // command takes the host's crash policy. This fixture's failed reading has
  // a `message` that throws a plain Error when main() reads it, after both
  // scans, so the diagnostic line is never written.
  const THROWING_MESSAGE = path.join(__dirname, 'fixtures', 'secret-read-guard-throwing-reading-message.cjs');
  const runErrorAfterScans = (extraEnv) => runHook(bash(String.raw`echo $'\x41UNREADABLE'; ls`),
    { env: { NODE_OPTIONS: `--require ${THROWING_MESSAGE}`, ...extraEnv } });

  test('opted in: an error after the scans that is not an overflow blocks as guard-error, cause hook-error', () => {
    const { GUARD_ERROR_CAUSE } = require(HOOK_PATH);
    assertGuardError(runErrorAfterScans(DENY_ENV), 'error after the scans, opted in', GUARD_ERROR_CAUSE.HOOK_ERROR);
  });

  test('unset: the same error after the scans is allowed, with nothing on stdout or stderr', () => {
    assertFailOpen(runErrorAfterScans({}), 'error after the scans, unset');
  });

  // scanBashReadings catches an error inside a scan so that the scans after it
  // still run (#5514), and main() gives it the crash policy the outer catch
  // gives. This fixture makes each scan of the command throw a TypeError at
  // its command word.
  const THROWING_SCAN = path.join(__dirname, 'fixtures', 'secret-read-guard-throwing-scan.cjs');
  const runErrorInScans = (extraEnv) => runHook(bash('SCANFAULT x; ls'),
    { env: { NODE_OPTIONS: `--require ${THROWING_SCAN}`, ...extraEnv } });

  test('opted in: an error inside the scans that is not an overflow blocks as guard-error, cause hook-error', () => {
    const { GUARD_ERROR_CAUSE } = require(HOOK_PATH);
    assertGuardError(runErrorInScans(DENY_ENV), 'error inside the scans, opted in', GUARD_ERROR_CAUSE.HOOK_ERROR);
  });

  test('unset: the same error inside the scans is allowed, with nothing on stdout or stderr', () => {
    assertFailOpen(runErrorInScans({}), 'error inside the scans, unset');
  });

  // command-too-complex is a verdict on a Bash command, so an overflow on any
  // other tool is a hook error like the rest. This fixture makes a Read
  // payload's `tool_input` overflow the stack when main() reads it.
  const OVERFLOWING_INPUT = path.join(__dirname, 'fixtures', 'secret-read-guard-overflowing-tool-input.cjs');
  const runOverflowOnRead = (extraEnv) => runHook(read('/p/OVERFLOWING_INPUT.txt'),
    { env: { NODE_OPTIONS: `--require ${OVERFLOWING_INPUT}`, ...extraEnv } });

  test('opted in: a stack overflow on a Read blocks as guard-error, cause hook-error, not command-too-complex', () => {
    const { GUARD_ERROR_CAUSE } = require(HOOK_PATH);
    assertGuardError(runOverflowOnRead(DENY_ENV), 'overflow on a Read, opted in', GUARD_ERROR_CAUSE.HOOK_ERROR);
  });

  test('unset: the same overflow on a Read is allowed, with nothing on stdout or stderr', () => {
    assertFailOpen(runOverflowOnRead({}), 'overflow on a Read, unset');
  });

  test('opted in: verdicts on a parsed payload are unchanged', () => {
    assertAllowed(runHook(bash('ls -la'), { env: DENY_ENV }), 'allow');
    assertBlocked(runHook(read('/p/.env'), { env: DENY_ENV }), 'Read', { code: 'secret-read', tool: 'Read', path: '/p/.env' });
    // A null payload is a deliberate allow (#2595), not a crash.
    assertAllowed(runHook('null', { env: DENY_ENV }), 'null payload');
  });

  // Any value but deny takes the default path, which stays silent on both
  // streams, byte for byte as before the opt-in existed.
  function assertFailOpen(r, label) {
    assertAllowed(r, label);
    assert.equal(r.stderr, '', `${label}: the default path must emit nothing on stderr`);
  }

  test('only the exact value deny opts in', () => {
    for (const value of ['DENY', 'Deny', '1', 'true', '', ' deny', 'deny ', 'allow']) {
      assertFailOpen(runHook(MALFORMED, { env: { [ON_CRASH_ENV]: value } }), `value ${JSON.stringify(value)}`);
    }
  });

  // Near misses of `deny`, one family per looser match a mutant could make: a
  // case-insensitive compare, a trim, a prefix or suffix test, a truthy flag.
  // Any string at all is the last family. An environment value holds no NUL.
  const PAD = fc.string({ unit: fc.constantFrom(' ', '\t', '\n', '\r'), maxLength: 3 });
  const nearMissOfDeny = fc.oneof(
    fc.array(fc.boolean(), { minLength: 4, maxLength: 4 })
      .map((upper) => [...'deny'].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join('')),
    fc.tuple(PAD, PAD).map(([head, tail]) => `${head}deny${tail}`),
    fc.string({ minLength: 1, maxLength: 4 }).map((tail) => `deny${tail}`),
    fc.string({ minLength: 1, maxLength: 4 }).map((head) => `${head}deny`),
    fc.constantFrom('1', 'true', 'yes', 'on', 'block', 'den'),
    fc.string(),
  ).filter((value) => value !== 'deny' && !value.includes('\0'));

  test('property: any value other than exactly deny keeps a crash fail-open', () => {
    fc.assert(fc.property(
      nearMissOfDeny,
      (value) => {
        assertFailOpen(runHook(MALFORMED, { env: { [ON_CRASH_ENV]: value } }), `value ${JSON.stringify(value)}`);
      },
    ), { seed: 5784, numRuns: 60 });
  });
});


describe('gsd-secret-read-guard: name-only git pathspecs and copy destinations (#4856)', () => {
  // `git check-ignore`, `git ls-files` and `git rm --cached` report or drop a
  // path's ignore / tracking status without printing the file, and a `cp`/`mv`
  // whose secret name is only the destination writes that name instead of
  // reading it. Only those operand positions are exempt: option values, other
  // git subcommands and every other operand are still checked, and an option
  // the exemption does not list fails closed.
  const allows = [
    // The issue's four commands and the triage acceptance criteria.
    'git check-ignore -v .env',
    'git ls-files --error-unmatch .env',
    'git rm --cached .env',
    'cp .env.example .env',
    'git check-ignore -v .env.production',
    'mv .env.example .env',
    // Pathspec shapes: several names, `--`, clustered flags, and git's own
    // option permutation (`--cached` after the pathspec is still the option).
    'git check-ignore -q .env .secrets',
    'git ls-files -- .env',
    'git ls-files -co --exclude-standard .env.local',
    'git rm -r --cached -- .secrets',
    'git rm .env --cached',
    // Global options before the subcommand.
    'git -C /p check-ignore -v .env',
    'git --no-pager -c core.quotepath=off ls-files .env',
    'git --git-dir=/p/.git rm --cached .env',
    // Prefix wrappers, compounds and nested shells reach the same exemption.
    'sudo git rm --cached .env',
    'cd /p && git check-ignore -q .env || echo tracked',
    "bash -c 'git rm --cached .env'",
    // Listed no-value flags and `--` ahead of exactly two operands.
    'cp -n .env.example .env',
    'cp -fv .env.example .env',
    'mv -i -- .env.example config/.env.local',
  ];
  for (const cmd of allows) {
    test(`allows ${JSON.stringify(cmd)}`, () => {
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  const blocks = [
    // Content-revealing git subcommands stay denied (the issue's list).
    ['git diff -- .env', '.env'],
    ['git log -p -- .env', '.env'],
    ['git blame .env', '.env'],
    ['git cat-file -p :.env', ':.env'],
    ['git grep KEY -- .env', '.env'],
    // `git rm` is exempt only with `--cached`; after `--` it is a pathspec.
    ['git rm .env', '.env'],
    ['git rm -- --cached .env', '.env'],
    // An option value is not a pathspec. `--pathspec-from-file` echoes the
    // file's lines in its "did not match" error, so its value stays checked,
    // and any unlisted option — including a cluster ending in the
    // value-taking `-X` — withdraws the exemption from the whole segment.
    ['git rm --cached --pathspec-from-file=.env', '--pathspec-from-file=.env'],
    ['git ls-files --exclude-from=.env', '--exclude-from=.env'],
    ['git ls-files -X .env', '.env'],
    ['git ls-files -ciX .env', '.env'],
    // Global option values stay checked, `-C` consumes its value (so the
    // subcommand below is `show`), and an unknown global option fails closed.
    ['git -C .secrets ls-files .env', '.secrets'],
    ['git -C ls-files show HEAD:.env', 'HEAD:.env'],
    ['git --frobnicate ls-files .env', '.env'],
    // The exemption never reaches another segment, a substitution or a redirect.
    ['git ls-files .env && cat .env', '.env'],
    ['git check-ignore -v "$(cat .env)"', '.env'],
    ['git check-ignore --stdin < .env', '.env'],
    ['git ls-files .env | xargs cat', '.env'],
    ['cp .env.example .env && cat .env', '.env'],
    // cp / mv: a secret source stays denied.
    ['mv .env backup', '.env'],
    ['cp .env.local .env', '.env.local'],
    // Operand-count boundary around the exempt shape of exactly two:
    // one operand (limit-1) has no destination to exempt …
    ['cp .env', '.env'],
    ['mv .env', '.env'],
    // … and three (limit+1), or `-t`, make the secret a source.
    ['cp .env.example .env /tmp', '.env'],
    ['cp -t /tmp .env.example .env', '.env'],
    ['cp --target-directory=/tmp .env.example .env', '.env'],
    // Even a listed option after the operands: under POSIXLY_CORRECT it is
    // the destination directory and `.env` becomes a source.
    ['cp .env.example .env -f', '.env'],
    // A backup keeps the old secret as `.env~`, a name the guard does not classify.
    ['cp -b .env.example .env', '.env'],
    ['cp --backup=numbered .env.example .env', '.env'],
    ['mv -S .bak .env.example .env', '.env'],
    // A link or an exchange makes the destination share or swap the secret.
    ['cp -s .env.example .env', '.env'],
    ['cp -l .env.example .env', '.env'],
    ['mv --exchange .env.example .env', '.env'],
  ];
  for (const [cmd, expectedPath] of blocks) {
    test(`blocks ${JSON.stringify(cmd)}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: expectedPath });
    });
  }

  // ── Properties over the git / cp / mv argv parsers ────────────────────────
  // Commands are word arrays drawn from vocabularies this test declares from
  // `git <subcommand> -h` and coreutils, never read back from the hook's own
  // tables, so a table edit cannot silently reshape the input space. Every run
  // spawns the hook, which keeps numRuns small; fast-check prints the seed
  // and the counterexample on failure.
  const BENIGN = fc.constantFrom('README.md', 'src/a.js', '.env.example', 'notes.txt', '.envrc');
  const NAME_ONLY = {
    'check-ignore': { short: ['q', 'v', 'z', 'n'], long: ['--quiet', '--verbose', '--non-matching', '--no-index'] },
    'ls-files': {
      short: ['c', 'd', 'm', 'o', 'i', 's', 'k', 'u', 'z', 't', 'v', 'f'],
      long: ['--cached', '--others', '--error-unmatch', '--exclude-standard', '--full-name', '--deduplicate'],
    },
    rm: { short: ['r', 'f', 'n', 'q'], long: ['--force', '--dry-run', '--quiet', '--ignore-unmatch'], requires: '--cached' },
    copy: { short: ['f', 'i', 'n', 'v'], long: ['--force', '--interactive', '--no-clobber', '--verbose'] },
  };
  // Not a no-value option of any carve-out: value-taking, backup, link,
  // exchange, target-directory, `=`-valued and unknown forms, plus a cluster
  // that pairs a letter some carve-out lists with one no carve-out lists.
  const UNLISTED = fc.oneof(
    fc.constantFrom('--frobnicate', '-X', '-x', '-Q', '--format=x', '--abbrev=7', '--backup', '-b',
      '-S', '--exchange', '--target-directory=/tmp', '--pathspec-from-file=list.txt'),
    fc.tuple(fc.constantFrom('v', 'f', 'n', 'q', 'c'), fc.constantFrom('X', 'Q', 'S', 'b')).map(([l, u]) => `-${l}${u}`),
  );
  // One element may hold an option and its value (`-C /p`), so an insertion
  // never lands between the two.
  const GIT_GLOBALS = fc.array(
    fc.constantFrom('--no-pager', '-P', '--no-optional-locks', '--no-advice', '-C /p', '-c core.quotepath=off'),
    { maxLength: 2 },
  );
  // A listed long option, or a single-dash cluster of 1–3 listed letters.
  const listedOption = (spec) => fc.oneof(
    fc.array(fc.constantFrom(...spec.short), { minLength: 1, maxLength: 3 }).map((ls) => `-${ls.join('')}`),
    fc.constantFrom(...spec.long),
  );

  // Options and secret pathspecs interleaved in any order (git permutes
  // options), behind any git global options. Always ends in a pathspec.
  const exemptGitCommand = fc.constantFrom('check-ignore', 'ls-files', 'rm').chain((sub) => {
    const spec = NAME_ONLY[sub];
    return fc.tuple(GIT_GLOBALS, fc.array(fc.oneof(listedOption(spec), SECRET), { maxLength: 4 }), fc.nat(), SECRET)
      .map(([globals, args, at, lastPathspec]) => {
        const words = [...args, lastPathspec];
        if (spec.requires) words.splice(at % words.length, 0, spec.requires);
        return ['git', ...globals, sub, ...words];
      });
  });
  // Listed options, an optional `--`, one non-secret source, a secret destination.
  const exemptCopyCommand = fc.tuple(
    fc.constantFrom('cp', 'mv'), fc.array(listedOption(NAME_ONLY.copy), { maxLength: 3 }), fc.boolean(), BENIGN, SECRET,
  ).map(([cmd, options, dashDash, source, destination]) => [cmd, ...options, ...(dashDash ? ['--'] : []), source, destination]);
  const exemptCommand = fc.oneof(exemptGitCommand, exemptCopyCommand);

  test('property: listed options in any order or cluster keep a name-only position exempt', () => {
    fc.assert(fc.property(exemptCommand, (words) => {
      const cmd = words.join(' ');
      assertAllowed(runHook(bash(cmd)), cmd);
    }), PROPERTY_RUNS);
  });

  test('property: one unlisted option anywhere after the command word withdraws the exemption', () => {
    fc.assert(fc.property(exemptCommand, UNLISTED, fc.nat(), (words, unlisted, at) => {
      const i = 1 + (at % words.length);
      const mutated = [...words.slice(0, i), unlisted, ...words.slice(i)];
      const cmd = mutated.join(' ');
      const out = assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash' });
      assert.ok(mutated.includes(out.path), `${cmd}: the block must name a secret word of the command, got ${out.path}`);
    }), PROPERTY_RUNS);
  });

  test('property: a cp/mv option after an operand withdraws the exemption, even a listed one', () => {
    // A trailing option is an operand under POSIXLY_CORRECT, so the
    // destination the hook would exempt is not the one cp/mv writes.
    fc.assert(fc.property(exemptCopyCommand, fc.oneof(listedOption(NAME_ONLY.copy), UNLISTED), fc.nat(), (words, option, at) => {
      const firstOperand = words.findIndex((w, k) => k > 0 && (!w.startsWith('-') || words[k - 1] === '--'));
      const i = firstOperand + 1 + (at % (words.length - firstOperand));
      const mutated = [...words.slice(0, i), option, ...words.slice(i)];
      const cmd = mutated.join(' ');
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: words[words.length - 1] });
    }), PROPERTY_RUNS);
  });

  test('property: a secret outside a name-only position is always blocked', () => {
    // A cp/mv source; `git rm` without `--cached` before `--` (after it,
    // `--cached` is a pathspec); or any operand of a git subcommand without a
    // carve-out, including a wrong-case spelling of one that has it — whatever
    // listed options surround it.
    const copySource = fc.tuple(
      fc.constantFrom('cp', 'mv'), fc.array(listedOption(NAME_ONLY.copy), { maxLength: 3 }), SECRET, fc.oneof(BENIGN, SECRET),
    ).map(([cmd, options, source, destination]) => ({ words: [cmd, ...options, source, destination], secret: source }));
    const otherGitSubcommand = fc.tuple(
      GIT_GLOBALS,
      fc.constantFrom('show', 'diff', 'log', 'blame', 'cat-file', 'grep', 'add', 'LS-FILES', 'Check-Ignore'),
      fc.array(listedOption(NAME_ONLY['ls-files']), { maxLength: 3 }),
      SECRET,
    ).map(([globals, sub, options, secret]) => ({ words: ['git', ...globals, sub, ...options, secret], secret }));
    const rmWithoutCached = fc.tuple(
      GIT_GLOBALS, fc.array(listedOption(NAME_ONLY.rm), { maxLength: 3 }), fc.boolean(), SECRET,
    ).map(([globals, options, cachedAfterDashDash, secret]) => ({
      words: ['git', ...globals, 'rm', ...options, ...(cachedAfterDashDash ? ['--', '--cached'] : []), secret],
      secret,
    }));
    fc.assert(fc.property(fc.oneof(copySource, rmWithoutCached, otherGitSubcommand), ({ words, secret }) => {
      const cmd = words.join(' ');
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: secret });
    }), PROPERTY_RUNS);
  });
});

// #5825: `gh api -F key=@file` and httpie request items open the file named after `@` and send its contents.

describe('gsd-secret-read-guard: a heredoc left waiting by a substitution closed on its line (#5515)', () => {
  const BS = '\\';
  const ORPHAN_BLOCKS = [
    ['a lone quote in the orphan body', ['echo $(cat <<EOF) x', "it's", 'EOF', 'cat .env']],
    ['a lone double quote in the orphan body', ['echo $(cat <<EOF) x', 'body "', 'EOF', 'cat .env']],
    ['an orphan in a process substitution', ['cat <(cat <<EOF) x', "it's", 'EOF', 'cat .env']],
    ['an orphan in a double-quoted substitution', ['echo "$(cat <<EOF)" x', "it's", 'EOF', 'cat .env']],
    ['a top-level tag continued across the orphan body', [`echo $(cat <<A) x; cat <<B${BS}`, 'A', 'C', 'body', 'BC', 'cat .env']],
    ['a plain orphan body', ['echo $(cat <<EOF) x', 'plain', 'EOF', 'cat .env']],
    ['a dash tag with tabs', ['echo $(cat <<-EOF) x', "\tit's", '\tEOF', 'cat .env']],
    ['a quoted tag', ['echo $(cat <<\'EOF\') x', "it's", 'EOF', 'cat .env']],
    ['two orphans in a row', ['echo $(cat <<A) $(cat <<B) x', "it's", 'A', 'say "', 'B', 'cat .env']],
    ['an orphan then a top-level heredoc', ['echo $(cat <<A) x; cat <<B', "it's", 'A', 'more "', 'B', 'cat .env']],
    ['a top-level heredoc then an orphan', ['cat <<B; echo $(cat <<A) x', 'first "', 'B', "it's", 'A', 'cat .env']],
    ['two orphans in one double-quoted word, the newline inside the second span', ['echo "$(cat <<A) $(cat <<B', 'A', 'B', ')" x', 'cat .env']],
    ['a heredoc inside a delimiter word substitution leaves no orphan', ['cat <<A$(:<<B)', 'A', 'cat .env']],
    ['a quoted delimiter word with a heredoc substitution', ["cat <<'A'$(:<<B)", 'A', 'cat .env']],
    ['two heredoc substitutions in a delimiter word', ['cat <<A$(:<<B)$(:<<C)', 'A', 'cat .env']],
    ['a heredoc substitution in the second delimiter word', ['cat <<A <<C$(:<<B)', 'A', 'C', 'cat .env']],
    ['a compound heredoc substitution in a delimiter word', ['cat <<A$(:;:<<B)', 'A', 'cat .env']],
    ['a dash delimiter word with a heredoc substitution', ['cat <<-A$(:<<B)', '\tA', 'cat .env']],
    ['an orphan ahead of a delimiter word with an empty span', ['sh<<S', '$(:<<B)<<A$()', 'A', 'cat .env']],
    ['an orphan ahead of a delimiter word with a span', ['sh<<S', '$(:<<B)<<A$(:)', 'A', 'cat .env']],
    ['an orphan ahead of a quoted delimiter word with a span', ['sh<<S', '$(:<<B)<<"A"$()', 'A', 'cat .env']],
    ['an orphan ahead of a dash delimiter word with a span', ['sh<<S', '$(:<<B)<<-A$()', 'A', 'cat .env']],
    ['an orphan ahead of a delimiter word with a heredoc span', ['sh<<S', '$(:<<B)<<A$(<<C)', 'A', 'cat .env']],
    ['an orphan ahead of a delimiter word with a backtick span', ['sh<<S', '$(:<<B)<<A`:`', 'A', 'cat .env']],
    ['an empty-tag heredoc in a span, piped to bash', ['<<A$()|bash', 'A', '<(<<)', 'cat .env']],
    ['an empty-tag heredoc in a substitution, piped to bash', ['<<A$()|bash', 'A', '$(<<)', 'cat .env']],
    ['an orphan in an eval body that spells the opener with quotes', ["eval '$(cat <''<B)", "cat .env'"]],
    ['an orphan in a bash -c body that spells the opener with quotes', ["bash -c '$(cat <''<B)", "cat .env'"]],
    ['two orphans in an eval body that spell the opener with quotes', ["eval '$(cat <''<A) $(cat <''<B)", 'A', "cat .env'"]],
    ['a read on the orphan body line, denied by the earlier reading', ['echo $(cat <<EOF) x', 'cat .env', 'EOF']],
    ['a read on the orphan body line of a process substitution', ['cat <(cat <<EOF) x', 'cat .env', 'EOF']],
    ['an orphan then a span with a newline in one double-quoted word, opener spelled with quotes', ["eval '\"$(cat <''<A) $(echo", ')"', "cat .env'"]],
    ['the same with a literal opener', ['"$(cat <<A) $(echo', ')"', 'cat .env']],
    ['nested spans too deep for the compat reading still name the read', ['$($($($(<<)', ') .env']],
    ['an orphan in a nested substitution', ['echo $(echo $(cat <<EOF)) x', "it's", 'EOF', 'cat .env']],
    ['a read in the substitution after the body', ['echo $(cat <<EOF) x', "it's", 'EOF', 'echo $(cat .env)']],
    ['an orphan nested in an orphan span, in textual order', ['echo $(cat <<A "$(cat <<B)") x', "it's", 'A', 'B', 'cat .env']],
  ];

  for (const [label, lines] of ORPHAN_BLOCKS) {
    test(`blocks: ${label}`, () => {
      assertBlocked(runHook(bash(lines.join('\n'))), label, { code: 'secret-read', tool: 'Bash' });
    });
  }

  const ORPHAN_ALLOWS = [
    ['a lone quote in the orphan body, harmless command after', ['echo $(cat <<EOF) x', "it's", 'EOF', 'echo ok']],
    ['an orphan in a process substitution, harmless command after', ['cat <(cat <<EOF) x', "it's", 'EOF', 'echo ok']],
    ['an orphan in a double-quoted substitution, harmless command after', ['echo "$(cat <<EOF)" x', "it's", 'EOF', 'echo ok']],
    ['a continued tag, harmless command after', [`echo $(cat <<A) x; cat <<B${BS}`, 'A', 'C', 'body', 'BC', 'echo ok']],
    ['a top-level heredoc with the read as data', ['cat <<EOF', 'cat .env', 'EOF']],
    ['nested orphans closed in reverse order swallow the read (bash reads A first)', ['echo $(cat <<A "$(cat <<B)") x', "it's", 'B', 'A', 'cat .env']],
    ['nested orphans, harmless command after', ['echo $(cat <<A "$(cat <<B)") x', "it's", 'A', 'B', 'echo ok']],
  ];

  for (const [label, lines] of ORPHAN_ALLOWS) {
    test(`allows: ${label}`, () => {
      assertAllowed(runHook(bash(lines.join('\n'))), label);
    });
  }

  test('a debugger spawn after an orphan heredoc line is still denied', () => {
    for (const lines of [
      ['echo $(cat <<EOF) x', 'claude --agent gsd-debugger', 'EOF', ''],
      ['cat <(cat <<EOF) x', 'claude --agent gsd-debugger', 'EOF', ''],
      ['echo $(cat <<EOF) x', 'claude --agent gsd-debugger'],
    ]) {
      assertBlocked(runHook(bash(lines.join('\n'))), lines.join('\\n'), { code: 'debugger-cli-spawn', tool: 'Bash' });
    }
  });

  test('a heredoc inside a substitution that spans lines is read as before', () => {
    assertBlocked(runHook(bash('echo $(cat <<EOF\nit\'s\nEOF\n) x\ncat .env')), 'a body inside the span, then a read', { code: 'secret-read', tool: 'Bash' });
  });

  test('an orphan body with any quote characters hides nothing after its terminator', () => {
    const bodyLine = fc.array(fc.constantFrom("'", '"', '{', '}', 'a', ' ', ';'), { maxLength: 12 }).map((chars) => chars.join(''));
    const opener = fc.constantFrom('echo $(cat <<EOF) x', 'cat <(cat <<EOF) x', 'echo "$(cat <<EOF)" x');
    fc.assert(
      fc.property(opener, fc.array(bodyLine, { maxLength: 4 }), (head, body) => {
        const lines = [head, ...body, 'EOF', 'cat .env'];
        assertBlocked(runHook(bash(lines.join('\n'))), lines.join('\\n'), { code: 'secret-read', tool: 'Bash' });
        const harmless = [head, ...body, 'EOF', 'echo ok'];
        assertAllowed(runHook(bash(harmless.join('\n'))), harmless.join('\\n'));
      }),
      { numRuns: 100 },
    );
  });

  test('many line continuations after many pending tags are judged in linear time', () => {
    const command = 'cat ' + '<<A '.repeat(20000) + `${BS}\n`.repeat(100000) + 'x';
    assertAllowed(runHook(bash(command)), 'many tags, many continuations');
    const orphans = 'echo ' + `$(cat <<A) ${BS}\n`.repeat(5000) + 'x';
    assertAllowed(runHook(bash(orphans)), 'many orphans, each followed by a continuation');
  });

  test('many orphans in one command are judged in linear time', () => {
    const opens = '$(cat <<EOF) '.repeat(500);
    const lines = [`echo ${opens}x`, ...Array(500).fill('EOF'), 'cat .env'];
    assertBlocked(runHook(bash(lines.join('\n'))), 'many empty orphans, each terminated, then a read', { code: 'secret-read', tool: 'Bash' });
  });
});

// #6433: procps `watch` takes a value in a separate word for -n/--interval and -q/--equexit, and the shell removes a
// backslash before `"` in a backtick span that sits inside a double-quoted string. The guard knew only `-n`, and left `\"`.

describe('gsd-secret-read-guard: gsd-debugger CLI spawn (#5214)', () => {
  const DEBUGGER_BLOCKS = [
    ['captured spawn 1 (prompt file, exit echo)',
      'claude -p "$(cat /tmp/gsd-debug-main-app-audio-silent-prompt.md)" --agent gsd-debugger --model opus --permission-mode bypassPermissions --no-session-persistence > /tmp/run1.out 2>/tmp/run1.err; echo "exit=$?"'],
    ['captured spawn 2 (heredoc prompt)',
      "claude -p --agent gsd-debugger --model opus --permission-mode bypassPermissions --no-session-persistence --output-format text > /tmp/run1.out 2>&1 <<'PROMPT'\n<resume_directive>\ncontinue the investigation\n</resume_directive>\nPROMPT"],
    ['captured spawn 3 (flags before the agent)',
      'claude --agent gsd-debugger --model opus -p "$(cat /tmp/gsd-dbg-iter1.md)" --output-format text --dangerously-skip-permissions > /tmp/i1.out 2> /tmp/i1.err; echo "exit=$?"'],
    ['--agent=VALUE form', 'claude -p hi --agent=gsd-debugger'],
    ['quoted agent value', 'claude --agent "gsd-debugger" -p hi'],
    ['single-quoted agent value', "claude --agent 'gsd-debugger' -p hi"],
    ['plugin-namespaced agent name', 'claude --agent gsd:gsd-debugger -p hi'],
    ['absolute path to the binary', '/usr/local/bin/claude --agent gsd-debugger -p hi'],
    ['claude.exe', 'claude.exe --agent gsd-debugger -p hi'],
    ['behind timeout', 'timeout 600 claude --agent gsd-debugger -p hi'],
    ['behind nohup and env assignments', 'nohup env FOO=1 claude --agent gsd-debugger -p hi &'],
    ['second command of a compound', 'cd /tmp && claude --agent gsd-debugger -p hi'],
    ['inside $( )', 'out=$(claude --agent gsd-debugger -p hi); echo "$out"'],
    ['inside bash -c', "bash -c 'claude --agent gsd-debugger -p hi'"],
    ['inside eval', 'eval "claude --agent gsd-debugger -p hi"'],
    ['brace alternatives in the value (#6439)', 'claude --agent {gsd-debugger,x} -p x'],
    ['brace alternative after a prefix (#6439)', 'claude --agent gsd-{debugger,x} -p x'],
    ['brace alternatives in the --agent= form (#6439)', 'claude -p x --agent={x,gsd-debugger}'],
    ['plugin-namespaced brace alternative (#6439)', 'claude --agent {gsd:gsd-debugger,x} -p x'],
    ['nested brace alternatives (#6439)', 'claude --agent {x,{y,gsd-debugger}} -p x'],
    ['a brace that spans the flag and its value (#6439)', 'claude {--agent,gsd-debugger} -p x'],
    ['a brace that builds an equals-form flag word (#6439)', 'claude --{agent,x}=gsd-debugger -p x'],
    ['a brace that appends the equals form (#6439)', 'claude --agent{,=gsd-debugger} -p x'],
    ['double-quoted alternatives inside the braces (#6439)', 'claude --agent {"gsd-debugger",x} -p x'],
    ['single-quoted alternatives inside the braces (#6439)', "claude --agent {'gsd-debugger',x} -p x"],
    ['a quoted prefix before a brace group (#6439)', 'claude --agent "gsd-"{debugger,x} -p x'],
    ['a letter range that includes the missing letter (#6439)', 'claude --agent gsd-debugge{a..z} -p x'],
    ['a degenerate letter range (#6439)', 'claude --agent gsd-debugge{r..r} -p x'],
    ['65 alternatives, past the expansion limit (#6439)', `claude --agent {${Array.from({ length: 65 }, (_, i) => `a${i}`).join(',')}} -p x`],
    ['piped', 'echo go | claude --agent gsd-debugger -p'],
    // #5514: a wrapper's own options, and their values, are not the command.
    ['behind timeout -k 5 10', 'timeout -k 5 10 claude --agent gsd-debugger -p hi'],
    ['behind timeout -s KILL 10', 'timeout -s KILL 10 claude --agent gsd-debugger -p hi'],
    ['behind env -i', 'env -i PATH="$PATH" claude --agent gsd-debugger -p hi'],
    ['behind env -u HOME', 'env -u HOME claude --agent gsd-debugger -p hi'],
    ['behind nice -n 5', 'nice -n 5 claude --agent gsd-debugger -p hi'],
    ['behind sudo -u me', 'sudo -u me claude --agent gsd-debugger -p hi'],
    ['behind sudo -E', 'sudo -E claude --agent gsd-debugger -p hi'],
    ['behind timeout --signal KILL 10', 'timeout --signal KILL 10 claude --agent gsd-debugger -p hi'],
    ['behind a long option prefix (timeout --sig KILL 10)', 'timeout --sig KILL 10 claude --agent gsd-debugger -p hi'],
    ['behind an attached value (nice -n5)', 'nice -n5 claude --agent gsd-debugger -p hi'],
    ['behind a legacy niceness (nice -5)', 'nice -5 claude --agent gsd-debugger -p hi'],
    ['behind combined short options (env -iu HOME)', 'env -iu HOME claude --agent gsd-debugger -p hi'],
    ['behind combined short options (sudo -Eu me)', 'sudo -Eu me claude --agent gsd-debugger -p hi'],
    ['behind sudo --user me', 'sudo --user me claude --agent gsd-debugger -p hi'],
    ['behind sudo --user=me', 'sudo --user=me claude --agent gsd-debugger -p hi'],
    ['behind env --ignore-environment', 'env --ignore-environment PATH="$PATH" claude --agent gsd-debugger -p hi'],
    ['behind env -C /tmp', 'env -C /tmp claude --agent gsd-debugger -p hi'],
    ['behind a -- end of options', 'sudo -u me -- claude --agent gsd-debugger -p hi'],
    ['behind doas -u me', 'doas -u me claude --agent gsd-debugger -p hi'],
    ['behind command -p', 'command -p claude --agent gsd-debugger -p hi'],
    ['in an env -S string', "env -S 'claude --agent gsd-debugger -p hi'"],
    ['in an attached env -S string', "env -S'claude --agent gsd-debugger -p hi'"],
    ['in env --split-string=', "env --split-string='claude --agent gsd-debugger -p hi'"],
    ['split between an env -S string and the words after it', "env -S 'claude --agent' gsd-debugger -p hi"],
    ['the agent flag after an env -S string that names only the binary', 'env -S "claude" --agent gsd-debugger -p hi'],
    ['env options inside an env -S string', "env -S '-i claude' --agent gsd-debugger -p hi"],
    ['an env -S string split by \\_', "env -S 'claude\\_--agent\\_gsd-debugger\\_-p\\_hi'"],
    ['a quoted script after an env -S string', "env -S 'bash -c' 'claude --agent gsd-debugger -p hi'"],
    // env reads an -S string by its own rules, not the shell's.
    ['an env -S string cut short by \\c', "env -S 'claude --agent gsd-debugger\\c ignored' -p hi"],
    ['an env -S string whose \\c ends the binary name', "env -S 'claude\\c' --agent gsd-debugger -p hi"],
    ["an escaped quote inside an env -S string's single quotes", `env -S "claude -p 'it\\\\'s' --agent gsd-debugger"`],
    ['a backtick in an env -S string', "env -S 'claude -p `hi --agent gsd-debugger'"],
    ['a << in an env -S string', "env -S 'claude -p << --agent gsd-debugger'"],
    ['vertical tabs between the words of an env -S string', "env -S 'claude\v--agent\vgsd-debugger\v-p\vhi'"],
    ['behind sudo --host', 'sudo --host myhost claude --agent gsd-debugger -p hi'],
    ['behind a chain of wrappers with options', 'timeout -k 5 10 nice -n 5 env -i PATH="$PATH" claude --agent gsd-debugger -p hi'],
    // The wrapper options #5627 reads, pinned for the launch too.
    ['behind env -P', 'env -P /usr/bin claude --agent gsd-debugger -p hi'],
    ['behind env -a', 'env -a name claude --agent gsd-debugger -p hi'],
    ['behind env --argv0', 'env --argv0 name claude --agent gsd-debugger -p hi'],
    ['behind stdbuf -oL', 'stdbuf -oL claude --agent gsd-debugger -p hi'],
    ['behind setsid', 'setsid claude --agent gsd-debugger -p hi'],
    ['behind exec', 'exec claude --agent gsd-debugger -p hi'],
    ['behind exec -a', 'exec -a name claude --agent gsd-debugger -p hi'],
    ['behind timeout 5 --', 'timeout 5 -- claude --agent gsd-debugger -p hi'],
  ];

  for (const [label, command] of DEBUGGER_BLOCKS) {
    test(`blocks: ${label}`, () => {
      assertBlocked(runHook(bash(command)), label, { code: 'debugger-cli-spawn', tool: 'Bash' });
    });
  }

  const DEBUGGER_ALLOWS = [
    ['another agent', 'claude --agent gsd-executor -p hi'],
    ['no agent flag', 'claude -p "summarize this"'],
    ['a version probe', 'claude --version'],
    ['an agent that only starts with the name', 'claude --agent gsd-debugger-extra -p hi'],
    ['the name in a quoted echo argument', 'echo "claude --agent gsd-debugger"'],
    ['the name in a commit message', 'git commit -m "docs: never run claude --agent gsd-debugger from Bash"'],
    ['searching for the text', 'grep -rn "agent gsd-debugger" agents/'],
    ['reading the agent file', 'cat agents/gsd-debugger.md'],
    ['the name in a heredoc body', "cat <<'EOF'\nclaude --agent gsd-debugger\nEOF"],
    ['a different binary that ends in claude', 'myclaude --agent gsd-debugger -p hi'],
    ['brace alternatives that name other agents (#6439)', 'claude --agent {gsd-planner,gsd-executor} -p x'],
    ['a brace word that only starts with the name (#6439)', 'claude --agent gsd-debugger{-extra,-more} -p x'],
    ['a letter range that cannot reach the name (#6439)', 'claude --agent gsd-debugge{a..q} -p x'],
    ['64 alternatives, at the expansion limit (#6439)', `claude --agent {${Array.from({ length: 64 }, (_, i) => `a${i}`).join(',')}} -p x`],
    ['63 alternatives, under the expansion limit (#6439)', `claude --agent {${Array.from({ length: 63 }, (_, i) => `a${i}`).join(',')}} -p x`],
    ['the gsd-tools model lookup the manager really runs', 'gsd_run query resolve-model gsd-debugger'],
    // #5514: the same wrappers in front of anything but a debugger launch.
    ['another agent behind timeout -k 5 10', 'timeout -k 5 10 claude --agent gsd-planner -p hi'],
    ['another agent behind env -i', 'env -i PATH="$PATH" claude --agent gsd-planner -p hi'],
    ['another agent behind sudo -u me', 'sudo -u me claude --agent gsd-planner -p hi'],
    ['another agent in an env -S string', "env -S 'claude --agent gsd-planner -p hi'"],
    ['the launch text as an argument behind nice -n 5', 'nice -n 5 echo claude --agent gsd-debugger'],
    ['a value that names the binary (env -u claude)', 'env -u claude printenv'],
    // env runs a program named `claude<TAB>--agent<TAB>gsd-debugger`: an escaped tab is part of the word.
    ['escaped tabs inside one env -S word', "env -S 'claude\\t--agent\\tgsd-debugger'"],
    ['a comment in an env -S string', "env -S '#claude --agent gsd-debugger'"],
  ];

  for (const [label, command] of DEBUGGER_ALLOWS) {
    test(`allows: ${label}`, () => {
      assertAllowed(runHook(bash(command)), label);
    });
  }

  test('property: a brace list after --agent is denied exactly when an alternative is the debugger agent (#6439)', () => {
    const fc = require('fast-check');
    const NAMES = ['gsd-debugger', 'gsd:gsd-debugger', 'gsd-planner', 'gsd-executor', 'x', 'gsd-debugger-extra'];
    fc.assert(fc.property(
      fc.array(fc.constantFrom(...NAMES), { minLength: 2, maxLength: 4 }),
      fc.boolean(),
      (alts, equalsForm) => {
        const list = `{${alts.join(',')}}`;
        const command = equalsForm ? `claude -p x --agent=${list}` : `claude --agent ${list} -p x`;
        const r = runHook(bash(command));
        if (alts.some((a) => a === 'gsd-debugger' || a === 'gsd:gsd-debugger')) {
          assertBlocked(r, command, { code: 'debugger-cli-spawn', tool: 'Bash' });
        } else {
          assertAllowed(r, command);
        }
      },
    ), { numRuns: 20 });
  });

  // This check finds spans with the same span finder as the secret-read scan
  // (#5267), so it reads each span both ways too: as paren counting does and
  // as bash 5 closes it. The third row is behind `timeout … bash -c`, which
  // only this check looks inside.
  const DEBUGGER_SPAN_BLOCKS = [
    ['in a `case` arm inside "$( )"', 'echo "$(case x in x) claude --agent gsd-debugger -p y;; esac)"'],
    ['after a `)` in a comment inside "$( )"', 'echo "$(echo hi # )\nclaude --agent gsd-debugger -p y)"'],
    ['in a `case` arm, behind timeout and bash -c',
      "timeout 5 bash -c 'echo \"$(case x in x) claude --agent gsd-debugger -p y;; esac)\"'"],
    // bash 3.2 ends the span at the pattern and runs the spawn; bash 5 rejects the line.
    ['after a span paren counting closes at a `case` pattern', 'echo "$(case x in y)"; claude --agent gsd-debugger -p z'],
  ];

  for (const [label, command] of DEBUGGER_SPAN_BLOCKS) {
    test(`blocks under either reading of a span: ${label}`, () => {
      assertBlocked(runHook(bash(command)), label, { code: 'debugger-cli-spawn', tool: 'Bash' });
    });
  }

  test('allows: the agent name as an echo argument in a `case` arm', () => {
    const command = 'echo "$(case x in x) echo gsd-debugger;; esac)"';
    assertAllowed(runHook(bash(command)), command);
  });

  test('the Kimi Shell vocabulary is covered too', () => {
    assertBlocked(
      runHook({ hook_event_name: 'PreToolUse', tool_name: 'Shell', tool_input: { command: 'claude --agent gsd-debugger -p hi' } }),
      'kimi shell',
      { code: 'debugger-cli-spawn', tool: 'Bash' },
    );
  });

  test('the denial names the Agent tool and the foreground flag so the model can recover', () => {
    const out = assertBlocked(runHook(bash('claude --agent gsd-debugger -p hi')), 'reason', { code: 'debugger-cli-spawn' });
    assert.match(out.reason, /Agent/);
    assert.match(out.reason, /run_in_background/);
  });

  test('a secret read in the same command still reports the secret code', () => {
    assertBlocked(runHook(bash('cat .env && claude --agent gsd-debugger -p hi')), 'both', { code: 'secret-read' });
  });

  test('a non-Bash tool with the same text is never inspected', () => {
    assertAllowed(runHook({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'notes-claude-agent-gsd-debugger.md' } }), 'read');
  });

  // #5628: the `timeout DURATION` unwrap used to copy the remaining word list
  // twice per wrapper, so cost grew with the square of the wrapper count.
  const MAX_COMMAND_BYTES = 1024 * 1024;
  const TAIL = 'claude --agent gsd-debugger';
  const padded = (bytes) => 'timeout 1 '.repeat(Math.floor((bytes - TAIL.length) / 10)) + TAIL;
  // A kill bound, not an elapsed-time assertion: a linear walk finishes in
  // ~0.2 s at 1 MiB, the quadratic one took 6 s on a fast machine (triage) and
  // ~20 s on a slower one, and OpenCode/Kilo kill a hook at 8 s. This bound sits
  // below every quadratic measurement and ~20x above the linear one, so a fast
  // host cannot pass pre-fix; the shared probe norm is too loose for that.
  const LINEAR_WALK_KILL_BOUND_MS = 4000;

  test('blocks: 1 MiB of leading timeout wrappers finishes inside the hook budget', () => {
    const r = runHookSeam(HOOK_PATH, [], {
      input: JSON.stringify(bash(padded(MAX_COMMAND_BYTES - 1))),
      env: hookEnv(),
      timeoutMs: LINEAR_WALK_KILL_BOUND_MS,
    });
    assertBlocked({ status: r.exitCode, stdout: r.stdout, stderr: r.stderr }, '1 MiB padded', { code: 'debugger-cli-spawn', tool: 'Bash' });
  });

  // limit: still scanned (debugger verdict); limit+1: denied unscanned by the cap.
  for (const [bytes, code] of [[MAX_COMMAND_BYTES, 'debugger-cli-spawn'], [MAX_COMMAND_BYTES + 1, 'command-too-large']]) {
    test(`a ${bytes}-byte command is denied as ${code}`, () => {
      const base = padded(bytes);
      const r = runHookSeam(HOOK_PATH, [], {
        input: JSON.stringify(bash(base + ' '.repeat(bytes - base.length))),
        env: hookEnv(),
        timeoutMs: LINEAR_WALK_KILL_BOUND_MS,
      });
      assertBlocked({ status: r.exitCode, stdout: r.stdout, stderr: r.stderr }, `${bytes} bytes`, { code });
    });
  }

  test('blocks: stacked timeouts', () => {
    assertBlocked(runHook(bash('timeout 1 timeout 1 claude --agent gsd-debugger')), 'stacked', { code: 'debugger-cli-spawn' });
  });

  test('blocks: timeout interleaved with prefix wrappers and flags', () => {
    assertBlocked(
      runHook(bash('sudo timeout 1 env X=1 timeout --foreground 2 claude --agent=gsd-debugger')),
      'interleaved',
      { code: 'debugger-cli-spawn' },
    );
  });

  for (const command of ['timeout 1 timeout', 'timeout', 'timeout 1', 'timeout -s', 'timeout 1 timeout 1 claude --agent gsd-executor']) {
    test(`allows: timeout wrappers that never reach the debugger (${command})`, () => {
      assertAllowed(runHook(bash(command)), command);
    });
  }

  test('property: stacked timeout wrappers only change the verdict through the final agent', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 40 }), fc.boolean(), (depth, isDebugger) => {
        const agent = isDebugger ? 'gsd-debugger' : 'gsd-executor';
        const r = runHook(bash(`${'timeout 1 '.repeat(depth)}claude --agent ${agent}`));
        return isDebugger ? r.status === 2 : r.status === 0;
      }),
      { numRuns: 12 },
    );
  });

  // #5441: bash gives `$'gsd-debugger'`, `$'gsd\x2ddebugger'` and
  // `$"gsd-debugger"` the value `gsd-debugger`, as it does the unquoted name,
  // so each is a launch. The check reads dollar-quoting the way the secret-read
  // scan does (#5255): under each shell's reading, then the plain one.
  const DOLLAR_QUOTED_BLOCKS = [
    ['ANSI-C quoted agent value', "claude --agent $'gsd-debugger' -p hi"],
    ['ANSI-C quoted --agent=VALUE', "claude --agent=$'gsd-debugger' -p hi"],
    ['ANSI-C hex escape in the agent value', "claude --agent $'gsd\\x2ddebugger' -p hi"],
    ['locale-quoted agent value', 'claude --agent $"gsd-debugger" -p hi'],
    ['ANSI-C quoted plugin-namespaced name', "claude --agent $'gsd:gsd-debugger' -p hi"],
    ['ANSI-C quoted binary name', "$'claude' --agent gsd-debugger -p hi"],
    ['ANSI-C quoted bash -c body', "bash -c $'claude --agent gsd-debugger -p hi'"],
    ['ANSI-C quoted eval operand', "eval $'claude --agent gsd-debugger -p hi'"],
    ['ANSI-C quoted value inside $( )', "out=$(claude --agent $'gsd-debugger' -p hi); echo \"$out\""],
    ['ANSI-C quoted value behind timeout', "timeout 600 claude --agent $'gsd-debugger' -p hi"],
    // The three spellings added on #5441: a span joined to plain text inside one
    // word, the flag quoted rather than its value, and an octal escape.
    ['ANSI-C span joined to plain text in the value', "claude --agent gsd-$'debugger' -p hi"],
    ['ANSI-C quoted flag', "claude $'--agent' gsd-debugger -p hi"],
    ['ANSI-C octal escape in the agent value', "claude --agent $'gsd\\055debugger' -p hi"],
    ['ANSI-C quoted --agent=VALUE word', "claude $'--agent=gsd-debugger' -p hi"],
    // Unquoting at one level brings dollar-quoting to the next: the operand is
    // read under the readings once the plain reading has removed the backslashes.
    ['dollar-quoting that appears once an eval operand is unquoted', "eval claude --agent \\$\\'gsd-debugger\\' -p hi"],
    // A launch only zsh runs: zsh 5.9 drops the backslash of `\-`, bash keeps it.
    // The check denies what any reading finds, as the secret-read scan does.
    ['a launch only the zsh reading decodes', "claude --agent $'gsd\\-debugger' -p hi"],
  ];

  for (const [label, command] of DOLLAR_QUOTED_BLOCKS) {
    test(`blocks: ${label}`, () => {
      assertBlocked(runHook(bash(command)), label, { code: 'debugger-cli-spawn', tool: 'Bash' });
    });
  }

  const DOLLAR_QUOTED_ALLOWS = [
    ['ANSI-C quoted other agent', "claude --agent $'gsd-planner' -p hi"],
    ['ANSI-C quoted agent that only starts with the name', "claude --agent $'gsd-debugger-extra' -p hi"],
    ['the launch text in an ANSI-C quoted echo argument', "echo $'claude --agent gsd-debugger'"],
    // The readings decode the value, and the binary must still be claude.
    ['a decoded debugger name passed to a binary that is not claude', "grep --agent $'gsd-debugger' notes.txt"],
  ];

  for (const [label, command] of DOLLAR_QUOTED_ALLOWS) {
    test(`allows: ${label}`, () => {
      assertAllowed(runHook(bash(command)), label);
    });
  }

  // The readings run on every command readsEachWay flags, which is wider than
  // dollar-quoting: a quote in a command that also holds `((` flags it. These
  // two rows hold no dollar-quoting and take the readings path.
  test('blocks: a launch in a command the readings gate flags with no dollar-quoting (#5441)', () => {
    const command = '(( n = 1 )); claude --agent "gsd-debugger" -p hi';
    assertBlocked(runHook(bash(command)), command, { code: 'debugger-cli-spawn', tool: 'Bash' });
  });

  test('allows: the launch text quoted in a command the readings gate flags with no dollar-quoting (#5441)', () => {
    const command = "(( n = 1 )); echo 'claude --agent gsd-debugger'";
    assertAllowed(runHook(bash(command)), command);
  });

  // #5441 was drift between two scans: #5285 gave the secret-read scan its
  // readings and the debugger check kept the plain reading. This row holds both
  // scans to one corpus. Each quoting shape spells `.env` for the secret-read
  // scan and the agent name for the debugger check, behind each carrier, and a
  // shape the secret-read scan decodes the debugger check must decode too. For
  // the agent name, a backslash before the first character is decoded by zsh
  // alone (zsh 5.9 drops the backslash of an unknown escape; bash keeps it); for
  // `.env` every reading finds the read, since a backslash also separates path
  // segments. So two more cell pairs each turn on one reading in BOTH scans, and
  // the row then fails when either scan drops its bash (the locale shape), zsh or
  // dash reading:
  //   - zsh alone drops the backslash of `\l` and `\d` (bash 5.2 keeps both);
  //   - dash 0.5.12 has no `$'…'`: it reads `$'\''}'` as `$`, `'\'` and `'}'`,
  //     so the command after the `;` runs, where bash and zsh 5.9 read `$'\''`
  //     as one quote character and stop on the unmatched `'` after the `}`.
  const ONE_READING_CELLS = [
    ['zsh alone decodes the escape', "cat $'.env.\\local'", "claude --agent $'gsd-\\debugger' -p hi"],
    ['dash alone ends the quote before the command',
      "echo $${$'\\''}'; cat .env", "echo $${$'\\''}'; claude --agent gsd-debugger -p hi"],
  ];
  test('parity: the debugger check decodes every quoting shape the secret-read scan decodes (#5441)', () => {
    const hex = (w) => [...w].map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('');
    const oct = (w) => [...w].map((c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`).join('');
    const ansiC = (c) => `$'${c.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const shapes = [
      ['ANSI-C', (w) => `$'${w}'`],
      ['locale', (w) => `$"${w}"`],
      ['ANSI-C hex escapes', (w) => `$'${hex(w)}'`],
      ['ANSI-C octal escapes', (w) => `$'${oct(w)}'`],
      ['ANSI-C span joined to plain text', (w) => `${w.slice(0, 2)}$'${w.slice(2)}'`],
      ['ANSI-C escape only zsh decodes', (w) => `$'\\${w}'`],
    ];
    const carriers = [
      ['top level', (c) => c],
      ['bash -c body', (c) => `bash -c ${ansiC(c)}`],
      ['eval operand', (c) => `eval ${ansiC(c)}`],
      ['inside $( )', (c) => `out=$(${c}); echo "$out"`],
      ['behind (( ))', (c) => `(( n = 1 )); ${c}`],
    ];
    const codeOf = (r) => (r.status === 2 ? JSON.parse(r.stdout).code : null);
    const mismatches = [];
    for (const [shapeLabel, shape] of shapes) {
      for (const [carrierLabel, carrier] of carriers) {
        const label = `${shapeLabel} / ${carrierLabel}`;
        const read = codeOf(runHook(bash(carrier(`cat ${shape('.env')}`))));
        assert.equal(read, 'secret-read', `${label}: the secret-read scan decodes the shape`);
        const spawn = codeOf(runHook(bash(carrier(`claude --agent ${shape('gsd-debugger')} -p hi`))));
        if (spawn !== 'debugger-cli-spawn') mismatches.push(label);
      }
    }
    for (const [label, readCommand, spawnCommand] of ONE_READING_CELLS) {
      assert.equal(codeOf(runHook(bash(readCommand))), 'secret-read', `${label}: the secret-read scan decodes the cell`);
      if (codeOf(runHook(bash(spawnCommand))) !== 'debugger-cli-spawn') mismatches.push(label);
    }
    assert.deepEqual(mismatches, [], 'shapes the secret-read scan decodes and the debugger check does not');
  });

  // The quoting of the agent value never changes the verdict: seven spellings,
  // each of the debugger and of another agent, every cell its own row.
  const VALUE_SPELLINGS = [
    ['bare', (a) => a],
    ['single-quoted', (a) => `'${a}'`],
    ['double-quoted', (a) => `"${a}"`],
    ['ANSI-C quoted', (a) => `$'${a}'`],
    ['locale-quoted', (a) => `$"${a}"`],
    ['ANSI-C quoted with a hex-escaped dash', (a) => `$'${a.replace('-', '\\x2d')}'`],
    ['ANSI-C quoted --agent=VALUE', (a) => `--agent=$'${a}'`],
  ];
  const launchWith = (value) => (value.startsWith('--agent=') ? `claude ${value} -p hi` : `claude --agent ${value} -p hi`);
  for (const [label, spell] of VALUE_SPELLINGS) {
    test(`blocks: the debugger as a ${label} agent value (#5441)`, () => {
      assertBlocked(runHook(bash(launchWith(spell('gsd-debugger')))), label, { code: 'debugger-cli-spawn', tool: 'Bash' });
    });
    test(`allows: another agent as a ${label} agent value (#5441)`, () => {
      assertAllowed(runHook(bash(launchWith(spell('gsd-executor')))), label);
    });
  }

  // Each character of the agent name is spelled at random as itself, `\xHH` or
  // `\NNN`, inside one `$'…'`: bash and zsh give every such spelling the name.
  test('property: escaping any characters of the agent name never changes the verdict (#5441)', () => {
    const forms = [
      (c) => c,
      (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`,
      (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`,
    ];
    const NAME_LENGTH = 'gsd-debugger'.length;
    assert.equal('gsd-executor'.length, NAME_LENGTH);
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.array(fc.integer({ min: 0, max: forms.length - 1 }), { minLength: NAME_LENGTH, maxLength: NAME_LENGTH }),
        (isDebugger, picks) => {
          const name = isDebugger ? 'gsd-debugger' : 'gsd-executor';
          const value = `$'${[...name].map((c, i) => forms[picks[i]](c)).join('')}'`;
          const r = runHook(bash(`claude --agent ${value} -p hi`));
          return isDebugger ? r.status === 2 : r.status === 0;
        },
      ),
      PROPERTY_RUNS,
    );
  });

  // A reading that cannot finish must not be read as "no launch": decoded, this
  // body is thousands of nested `"$(`, which the bash reading overflows on. The
  // plain reading takes it as one literal word and finds nothing, so a scan that
  // dropped the reading's error would answer null. The module keeps its budgets
  // across in-process calls, and a budget an earlier call left spent answers
  // command-too-complex whatever the scan does, so the row sets them afresh
  // (scanBashCommand sets every one) and checks that a plain command scans clean.
  test('a reading that cannot finish is not read as no launch (#5441)', () => {
    const { scanBashCommand, scanDebuggerSpawn } = require(HOOK_PATH);
    const command = `bash -c $'${'\\x22$('.repeat(20000)}'`;
    assert.equal(scanBashCommand('true'), null);
    assert.equal(scanDebuggerSpawn('echo hi'), null, 'the budgets are not spent before the row');
    scanBashCommand('true');
    let verdict = null;
    let thrown = null;
    try {
      verdict = scanDebuggerSpawn(command);
    } catch (e) {
      thrown = e;
    }
    if (thrown !== null) {
      // main() denies a Bash command whose scan throws a RangeError as command-too-complex.
      assert.ok(thrown instanceof RangeError, `expected a stack overflow, got ${thrown}`);
    } else {
      assert.deepEqual(verdict, { code: 'command-too-complex', text: '' });
    }
  });
});


describe('gsd-secret-read-guard: bundled short-flag clusters (#5046)', () => {
  // operandNamesSecret is the parser: for a single-dash word it checks the
  // value after the run of option characters, in addition to the historical
  // two-character strip. A digit-first cluster (`grep -2if.env pat f`) is read
  // the same way as a letter-first one.
  //
  // The prefix vocabulary is drawn from real short options, never read back from
  // the hook's own tables, and covers both first-character classes: letters, a
  // context-count digit, and mixed clusters.
  const CLUSTER_PREFIX = fc.oneof(
    fc.constantFrom('i', 'n', 'v', 'q', 'c', '2', '1', '0', 'i2', '2i', 'n2', 'if', 'nf', 'i1f'),
    fc.array(fc.constantFrom('i', 'n', 'v', 'f', 'q', 'c', '2', '1'), { minLength: 1, maxLength: 4 })
      .map((l) => l.join('')),
  );
  // Template / look-alike names the guard must keep allowing in the same cluster
  // shape. A template suffix and `.envrc` never name a secret, so widening the
  // cluster guard must not start denying them.
  const CLUSTER_LOOKALIKE = fc.constantFrom('.env.example', '.env.sample', '.env.template', '.env.dist', '.envrc');

  test('a bundled short-flag cluster hides no secret name, at any cluster length', () => {
    fc.assert(fc.property(CLUSTER_PREFIX, SECRET, (prefix, secret) => {
      const cluster = `-${prefix}${secret}`;
      const cmd = `grep ${cluster} pat f`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: cluster });
    }), PROPERTY_RUNS);
  });

  test('the same cluster with a template or look-alike name stays allowed', () => {
    fc.assert(fc.property(CLUSTER_PREFIX, CLUSTER_LOOKALIKE, (prefix, lookalike) => {
      const cmd = `grep -${prefix}${lookalike} pat f`;
      assertAllowed(runHook(bash(cmd)), cmd);
    }), PROPERTY_RUNS);
  });

  // Boundary cases the generated clusters cannot reach: the value follows one
  // option character, two, or three, and a cluster with no secret-bearing value
  // keeps the historical strip. One test per row, so a failing row names itself.
  for (const cluster of ['-2.env', '-1.env', '-i.env', '-if.env', '-2if.env', '-nif.env', '-2nif.env']) {
    test(`cluster boundary: grep ${cluster} reaches the secret name`, () => {
      const cmd = `grep ${cluster} pat f`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: cluster });
    });
  }
  for (const cluster of ['-i', '-2', '-12', '-vvv']) {
    test(`cluster boundary: grep ${cluster} names nothing and stays allowed`, () => {
      const cmd = `grep ${cluster} pat f`;
      assertAllowed(runHook(bash(cmd)), cmd);
    });
  }

  // `=`-valued and quoted clusters. For `-f=.env`, `isSecretBasename('=.env')`
  // is false; the block comes from the value after the `=` (intentionally
  // over-broad: grep would read a file literally named `=.env`). Quoted forms
  // are checked after quote-stripping. The reported path is the whole cluster
  // the caller wrote.
  for (const [cluster, path] of [
    ['-f=.env', '-f=.env'],
    ['-if=.env', '-if=.env'],
    ['-nf=.env', '-nf=.env'],
    ["-if'.env'", '-if.env'],
    ['-if".env"', '-if.env'],
  ]) {
    test(`an =-valued or quoted cluster is blocked: grep ${cluster}`, () => {
      const cmd = `grep ${cluster} pat f`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path });
    });
  }

  // New denials vs base: secret-named *values* of non-file options. On base the
  // cluster was cut at two characters, so `-am.env` was read as operand `m.env`
  // and allowed. Failing safe toward blocking is stated in the changeset.
  for (const [cmd, path] of [
    ['git commit -am.env', '-am.env'],
    ['head -n1.env', '-n1.env'],
  ]) {
    test(`a secret-named option value is blocked (new denial): ${cmd}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path });
    });
  }

  // Documented fail-safe false positive (#5046): the run of option characters
  // also swallows the leading letters and digits of a value, so the check sees
  // only the trailing `.env` and a non-secret name such as `app.env` is denied
  // here although `cat app.env` is allowed. A cluster is lexically ambiguous
  // (`-fapp.env` is option `f` with file `app.env`), and reading it as a file
  // would reopen the bypass, so the class is pinned rather than narrowed.
  for (const [cmd, path] of [
    ['grep -fapp.env pat f', '-fapp.env'],
    ['grep -fprod.env pat f', '-fprod.env'],
    ['grep -ofoo.env pat f', '-ofoo.env'],
    ['git log -Sconfig.env', '-Sconfig.env'],
    ['sort -k2.env f', '-k2.env'],
  ]) {
    test(`an alphanumeric-leading value ending in a secret name is blocked (documented class): ${cmd}`, () => {
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path });
    });
  }

  test('git log -S.env stays blocked (pre-existing denial, not new)', () => {
    const cmd = 'git log -S.env';
    assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: '-S.env' });
  });

  // Expansion forms inside a cluster are the pre-existing glob / shell-expansion
  // class: the unbundled equivalent is allowed too. Asserted as a pair per
  // form, so a clustered form that becomes stricter or looser than the plain
  // one shows up as a divergence.
  for (const [clustered, plain] of [
    ['grep -if.env* pat f', 'grep .env* f'],
    ['grep -if.en? pat f', 'grep .en? f'],
    ['grep -if.env~ pat f', 'grep .env~ f'],
    ['grep -if$(echo .env) pat f', 'grep $(echo .env) f'],
    ['grep -if{.env,x} pat f', 'grep {.env,x} f'],
  ]) {
    test(`expansion form matches its unbundled form: ${clustered}`, () => {
      assertAllowed(runHook(bash(clustered)), clustered);
      assertAllowed(runHook(bash(plain)), plain);
    });
  }

  // Length rows: a secret after a long non-dot prefix is still found; a long
  // word with no `.` stays allowed.
  for (const n of [199, 200, 201]) {
    test(`long single-dash word (${n} chars before the name) is blocked; no-dot form is allowed`, () => {
      const prefix = 'a'.repeat(n);
      const blocked = `grep -${prefix}.env pat f`;
      assertBlocked(runHook(bash(blocked)), blocked, { tool: 'Bash', path: `-${prefix}.env` });
      const allowed = `grep -${prefix} pat f`;
      assertAllowed(runHook(bash(allowed)), allowed);
    });
  }

  // Dot-dense rows. `.` is not an option character, so `-.....env` holds no
  // bundled value; it is judged by the two-character strip, as on base.
  for (const n of [199, 200, 201]) {
    test(`dot-dense word (${n} dots) is judged as on base`, () => {
      const dense = `grep -${'.'.repeat(n)}pat f`;
      assertAllowed(runHook(bash(dense)), dense);
      const denseTail = `grep -${'.'.repeat(n)}.env pat f`;
      assertAllowed(runHook(bash(denseTail)), denseTail);
      const interleaved = `grep -${'.a'.repeat(n)}pat f`;
      assertAllowed(runHook(bash(interleaved)), interleaved);
    });
  }

  // Secret-prefix-dense values: the shape that made the old tail walk
  // quadratic. The value is one string checked a fixed number of times, so
  // the verdict is the same at every length. Verdict only, no wall-clock
  // assertion. The 20,000-unit rows are 80,000+ characters.
  for (const n of [199, 200, 201, 20000]) {
    test(`dense value, ${n} units: \`.env\` x N + \`.example\` is allowed`, () => {
      const cmd = `grep -i${'.env'.repeat(n)}.example pat f`;
      assertAllowed(runHook(bash(cmd)), cmd);
    });
    test(`dense value, ${n} units: \`.envrc\` x N is allowed`, () => {
      const cmd = `grep -i${'.envrc'.repeat(n)} pat f`;
      assertAllowed(runHook(bash(cmd)), cmd);
    });
    test(`dense value, ${n} units: \`.envrc\` x N + \`/.env\` is blocked`, () => {
      const word = `-i${'.envrc'.repeat(n)}/.env`;
      const cmd = `grep ${word} pat f`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: word });
    });
    test(`dense value, ${n} units: \`.env\` x N is blocked`, () => {
      const word = `-if${'.env'.repeat(n)}`;
      const cmd = `grep ${word} pat f`;
      assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', path: word });
    });
  }

  // The bundled verdict equals the verdict for the same value given unbundled
  // (`cat <value>`), for random option runs and values built from the
  // `.env` / `.envrc` / `.secrets` look-alikes with a random terminal. Values
  // never start with a letter or digit (LEAD_UNIT), so the documented
  // alphanumeric-leading divergence above is outside this property's scope.
  const FLAG_RUN = fc.array(fc.constantFrom('i', 'n', 'f', 'v', '2', '1', 'A'), { minLength: 1, maxLength: 4 })
    .map((l) => l.join(''));
  const LEAD_UNIT = fc.constantFrom('.env', '.envrc', '.ENVRC', '.secrets.bak', '.env.example', '.secretsx', '/', '.');
  const DENSE_UNIT = fc.constantFrom('.env', '.envrc', '.ENVRC', '.secrets.bak', '.env.example', '.secretsx', 'a', '/');
  const DENSE_TERMINAL = fc.constantFrom('', '.example', '.local', '.env', '.ENV', '.envrc', '.secrets', '/x', '.sample', '.env.', ':x');
  test('property: a bundled value is judged like the same value unbundled', () => {
    fc.assert(fc.property(
      FLAG_RUN,
      LEAD_UNIT,
      fc.array(DENSE_UNIT, { maxLength: 12 }),
      DENSE_TERMINAL,
      (flags, lead, units, terminal) => {
        const value = lead + units.join('') + terminal;
        const bundled = runHook(bash(`grep -${flags}${value} pat f`));
        const reference = runHook(bash(`cat ${value}`));
        assert.equal(
          bundled.status === 2,
          reference.status === 2,
          `-${flags}${value}: bundled exit ${bundled.status}, unbundled exit ${reference.status}`,
        );
      },
    ), PROPERTY_RUNS);
  });
});


describe('findSecretRead returns one result shape (#5255)', () => {
  const { findSecretRead } = require(HOOK_PATH);
  const R = String.raw;
  for (const [cmd, want] of [
    ['cat .env', { code: 'secret-read', text: '.env' }],
    ['cat < .env', { code: 'secret-read', text: '.env' }],
    [R`cat $'.e\x6ev'`, { code: 'secret-read', text: '.env' }],
    ['find . -name x | xargs cat .env', { code: 'secret-read', text: '.env' }],
    [R`echo $'abc`, { code: 'ansi-c-unterminated', text: R`$'abc` }],
    ['ls', null],
  ]) {
    test(`${JSON.stringify(cmd)} -> ${JSON.stringify(want)}`, () => {
      assert.deepEqual(findSecretRead(cmd, 0), want);
    });
  }
});

/**
 * #4432: `hooks.secret_read_exempt` in `.planning/config.json` lets a project
 * exempt a named file from this guard, but only a file committed in HEAD as a
 * regular blob; Read/Grep resolve a relative path against the payload `cwd`,
 * Bash honors absolute paths only.
 *
 * Matrix rows covered (50-test-matrix.md, suite H):
 *   1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 23 32 33 34 35 38
 * Rows 17-22, 24-31, 36, 37, 41, 43 are suite L (tests/secret-read-exemptions.test.cjs);
 * rows 39-40 are suite C (tests/config.test.cjs).
 *
 * Fixture: a real git repo whose HEAD commits `.env.production` (the template,
 * content `KEY=CHANGE_ME`) and `.secrets`; `.env` and `apps/api/.env.production`
 * are left untracked.
 */

describe('regressions: #6584 — a line that starts with a heredoc delimiter inside a substitution ends the body and runs the rest', () => {
  // bash 5.2 and 5.3 end the body of a heredoc opened inside `$( )` / `<( )` at a line that
  // STARTS with the delimiter and run what follows it on that line, so the `cat <name>` below
  // is a command bash executes. The guard ended a body only at a line equal to the delimiter
  // and read that line as body text. The first eight shapes come from the issue's measured table;
  // the controls are the issue's top-level and delimiter-then-paren rows plus benign bodies.
  const shapes = (name) => [
    ['double-quoted substitution', `echo "$(cat <<E\nE cat ${name})"; : "\nE\n)"`],
    ['quoted tag', `echo "$(cat <<'E'\nE cat ${name})"; : "\nE\n)"`],
    ['dash with a tabbed line', `echo "$(cat <<-E\n\tE cat ${name})"; : "\nE\n)"`],
    ['no double quotes', `echo $(cat <<E\nE cat ${name}); : \nE\n)`],
    ['after a body line', `echo "$(cat <<E\nbody\nE cat ${name})"; : "\nE\n)"`],
    ['process substitution', `cat <(cat <<E\nE cat ${name}); : \nE\n)`],
    ['if branch', `echo "$(if :; then cat <<E\nE cat ${name})"; : "\nE\nfi)"`],
    ['empty delimiter', `echo "$(cat <<""\ncat ${name})"; : "\n\n)"`],
    // Beyond the issue's table: an array literal opens the same span, and two pending heredocs
    // end at a prefix line in either order.
    ['array literal', `echo "$(a=(cat <<E\nE cat ${name}))"`],
    ['two heredocs, first ended by a prefix line', `echo "$(cat <<A <<B\nA cat ${name}\nB\n)"`],
    ['two heredocs, second ended by a prefix line', `echo "$(cat <<A <<B\nA\nB cat ${name})"`],
    // More distinct delimiters than the gate scans for: it hands the command to the budgeted pass instead.
    ['twenty distinct delimiters before the prefix line', `echo "$(cat ${Array.from({ length: 20 }, (_, i) => `<<T${i}`).join(' ')}\nT0 cat ${name})"`],
  ];

  for (const [label, cmd] of shapes('.env')) {
    test(`blocks the read on a delimiter-prefixed line: ${label}`, () => {
      assertBlocked(runHook(bash(cmd)), label, { tool: 'Bash' });
    });
  }

  test('property: every shape blocks for every secret name', () => {
    fc.assert(
      fc.property(SECRET, (name) => {
        for (const [label, cmd] of shapes(name)) {
          assertBlocked(runHook(bash(cmd)), `${label} ${name}`, { tool: 'Bash' });
        }
        return true;
      }),
      PROPERTY_RUNS,
    );
  });

  const allows = [
    // The same text with no substitution around it is not read by bash.
    ['top-level heredoc whose body line starts with the tag', 'cat <<E\nE cat .env\nE'],
    // A commit-message heredoc and a body line that only starts with the tag.
    ['commit message heredoc', 'git commit -m "$(cat <<\'EOF\'\nfix: x\nEOF\n)"'],
    ['prefix line holding no read inside a substitution', 'echo "$(cat <<E\nE is for everything\nE\n)"'],
    ['two heredocs with benign prefix lines', 'echo "$(cat <<A <<B\nA x\nbody\nB\n)"'],
    // The whole-line rule holds wherever no substitution surrounds the heredoc.
    ['bash -c script with a prefix line', `bash -c 'cat <<E\nE cat .env\nE'`],
    // `<<-` strips tabs only; spaces keep the line from starting with the tag.
    ['dash heredoc with a space-led line', 'echo "$(cat <<-E\n  E cat .env\nE\n)"'],
    ['CRLF line after the tag', 'echo "$(cat <<E\r\nE cat .env)"'],
  ];
  for (const [label, cmd] of allows) {
    test(`allows ${label}`, () => {
      assertAllowed(runHook(bash(cmd)), label);
    });
  }

  test('blocks a commit-message body line that starts with the tag and names a secret (bash 5.3 would end the body there)', () => {
    assertBlocked(runHook(bash(`git commit -m "$(cat <<'EOF'\nEOFX see .env docs\nEOF\n)"`)), 'tag-prefixed commit line', { tool: 'Bash' });
  });

  test('keeps blocking the delimiter-then-paren shape', () => {
    assertBlocked(runHook(bash('echo "$(cat <<E\nE)"; cat .env; : "\nE\n)"')), 'delimiter then paren', { tool: 'Bash' });
  });
});

describe('gsd-secret-read-guard: scripts with many default expansions, and the length bound (#6748)', () => {
  const { scanBashCommand, workSpent } = require(HOOK_PATH);
  const TOO_COMPLEX = { code: 'command-too-complex', text: '' };
  // The guard's length bound for text holding a default expansion (MAX_PARAM_TEXT), spelled out so a change to it is seen here.
  const BOUND = 262144;
  const scan = (command) => scanBashCommand(command);

  // Two defaults on a line, none reading a file: the report's shape. `IFS=$'\t'` makes the guard read each line under more readings.
  const defaultLine = (i) => `echo "\${v${i}:-x}"; [ -n "\${w${i}:+y}" ] && a=1`;
  const script = (n, extra = []) => [...Array.from({ length: n }, (_, i) => defaultLine(i)), ...extra].join('\n');
  const heredoc = (n, extra) => `bash <<'EOF'\nIFS=$'\\t'\n${script(n, extra)}\nEOF`;

  describe('a heredoc script of defaults that read no file', () => {
    for (const n of [29, 30, 100]) {
      test(`${n} lines are allowed`, () => {
        assert.equal(scan(heredoc(n)), null);
      });
    }
    test('lines past what the scan budget can cover are command-too-complex, never secret-read', () => {
      assert.deepEqual(scan(heredoc(1000)), TOO_COMPLEX);
    });
    test('the scan work grows with the script, not with its defaults times its length', () => {
      const cost = (n) => { assert.equal(scan(heredoc(n)), null, `${n} lines`); return workSpent().scan; };
      const half = cost(40);
      const whole = cost(80);
      assert.ok(whole <= 2.2 * half, `80 lines cost ${whole}, 40 lines cost ${half}`);
    });
  });

  describe('a read among the defaults is still denied', () => {
    const rows = [
      ['a secret named by a default', heredoc(30, ['cat ${s:-.env}'])],
      ['a command assembled by a default', heredoc(30, ['${s:-cat .env}'])],
      ['a default holding a quote that hides the read from a flat scan', heredoc(30, ['echo ${q:-"}; cat .env; echo "}'])],
      ['the read ahead of the defaults', `bash <<'EOF'\n${'${s:-cat .env}'}\n${script(30)}\nEOF`],
      ['a default on a line that continues the next', heredoc(30, ['cat \\', '${s:-.env}'])],
      ['eval of a default', 'eval ${x:-cat .env}'],
      ['a plain read', 'cat .env'],
      // A default that is a heredoc terminator or a compound-command word, alone in command position, is still read
      // through every variant (isolated review).
      ['a terminator-word default, then a read the early-ended heredoc runs', heredoc(30, ['cat <<A', '${p:-A}', 'cat <<B', 'A', '${s:-cat .env}'])],
      ['a terminator-word default with EOF-like words', heredoc(30, ['cat <<X', '${p:-X}', 'cat <<Y', 'X', '${s:-cat .env}'])],
      ['a keyword default, then a read', heredoc(30, ['for i in 1; do', 'echo ${p:-done}', 'done', '${s:-cat .env}'])],
      ['a keyword default outside a heredoc', `${script(30)}\nfor i in 1; do\necho \${p:-done}\ndone\n\${s:-cat .env}`],
      ['an opening-word default, then a read on the next line', heredoc(30, ['echo ${p:-case x in}', '${s:-cat .env}'])],
      ['a lone while default, then a read on the next line', heredoc(30, ['${p:-while true}', '${s:-cat .env}'])],
      ['a lone if default outside a heredoc, then a read', `${script(30)}\n\${p:-if true}\n\${s:-cat .env}`],
      ['a lone done default closing a loop early', heredoc(30, ['for i in 1; do', '${p:-done}', 'done', '${s:-cat .env}'])],
      ['a lone fi default closing a conditional early', heredoc(30, ['if true; then', '${p:-fi}', 'fi', '${s:-cat .env}'])],
      ['a lone esac default closing a case early', heredoc(30, ['case x in x)', '${p:-esac}', 'esac', '${s:-cat .env}'])],
      ['a terminator default behind a continued heredoc operator', heredoc(30, ['cat <\\', '<A', '${p:-A}', 'cat <\\', '<B', 'A', '${s:-cat .env}'])],
      ['a terminator default behind an empty-quote heredoc operator', `${script(30)}\ncat <''<A\n\${p:-A}\ncat <''<B\nA\n\${s:-cat .env}`],
    ];
    for (const [name, cmd] of rows) {
      test(`${name}`, () => {
        assert.equal(scan(cmd).code, 'secret-read');
      });
    }
  });

  describe('the length bound applies only to text that holds a default operator', () => {
    const wrap = {
      'a heredoc body': (text) => `bash <<'EOF'\n${text}\nEOF`,
      'a bash -c body': (text) => `bash -c '${text}'`,
      'an eval body': (text) => `eval "${text}"`,
      'a cat operand': (text) => `cat "${text}"`,
    };
    // Text of exactly `length` characters whose first line or prefix is `lead`, then filler that names no file. A heredoc's
    // body ends in the newline before its terminator, so its filler is one shorter.
    const text = (shape, length, lead) => lead + 'a'.repeat(length - (shape === 'a heredoc body' ? 1 : 0) - lead.length);
    const leadOf = (shape, name) => (shape === 'a cat operand' ? `\${${name}}/` : `echo \${${name}}; : <`);
    for (const [shape, wrapIt] of Object.entries(wrap)) {
      for (const length of [BOUND - 1, BOUND, BOUND + 1]) {
        test(`${shape} holding \${HOME}, ${length} characters, is allowed`, () => {
          assert.equal(scan(wrapIt(text(shape, length, leadOf(shape, 'HOME')))), null);
        });
      }
      test(`${shape} holding a default operator past the bound is command-too-complex`, () => {
        assert.deepEqual(scan(wrapIt(text(shape, BOUND + 1, leadOf(shape, 'x:-a')))), TOO_COMPLEX);
      });
      for (const length of [BOUND - 1, BOUND]) {
        test(`${shape} at ${length} characters that holds a default operator is read, not refused`, () => {
          assert.equal(scan(wrapIt(text(shape, length, leadOf(shape, 'x:-a')))), null);
        });
      }
    }
    test('an operand past the bound with only operator-free expansions is allowed', () => {
      assert.equal(scan(`echo "\${HOME}${'a'.repeat(BOUND)}"`), null);
    });
    test('a heredoc of 20,165 plain ${HOME} lines is allowed', () => {
      assert.equal(scan(`bash <<'EOF'\n${'echo ${HOME}\n'.repeat(20165)}EOF`), null);
    });
    test('a secret named past the bound by an expansion with no default is still read', () => {
      assert.equal(scan(`bash -c 'cat \${HOME}/.env; : <${'a'.repeat(BOUND)}'`).code, 'secret-read');
    });
  });

  // Property: a script of n default lines reads a secret exactly when one of its lines names it, wherever that line stands.
  test('property: a secret default among n default lines is denied at any position, and n lines alone are allowed', () => {
    const SECRET_LINES = ['cat ${s:-.env}', '${s:-cat .env}', 'cat ${s:-.e}nv', 'cat .env${s:+}'];
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 60 }), fc.nat(60), fc.constantFrom(...SECRET_LINES),
      (n, at, secret) => {
        const lines = Array.from({ length: n }, (_, i) => defaultLine(i));
        assert.equal(scan(`bash <<'EOF'\n${lines.join('\n')}\nEOF`), null, `${n} lines`);
        lines.splice(Math.min(at, n), 0, secret);
        assert.equal(scan(`bash <<'EOF'\n${lines.join('\n')}\nEOF`).code, 'secret-read', `${secret} at ${Math.min(at, n)} of ${n}`);
        return true;
      },
    ), { ...PROPERTY_RUNS, numRuns: 25 });
  });

  // Property: grouping defaults must never hide a read the one-default-at-a-time variants expose, whatever words the
  // defaults are (heredoc terminators and compound-command keywords included) and wherever the heredocs fall.
  test('property: a read stays denied behind defaults that are terminator words or keywords', () => {
    const WORDS = ['A', 'B', 'EOF', 'X', 'done', 'fi', 'esac', 'then', 'x', 'y', 'case x in', 'while true', 'until false', 'for i in 1 2', 'select i in a b', 'if true', 'function f', 'time', '! true'];
    const OPENERS = [['for i in 1; do', 'done'], ['if true; then', 'fi'], ['true', 'true']];
    fc.assert(fc.property(
      fc.array(fc.constantFrom(...WORDS), { minLength: 0, maxLength: 12 }),
      fc.array(fc.constantFrom(...OPENERS), { minLength: 0, maxLength: 4 }),
      fc.constantFrom('${s:-cat .env}', 'cat ${s:-.env}'),
      (words, openers, secret) => {
        const lines = [...Array.from({ length: 14 }, (_, i) => `echo \${p${i}:-z${i}}`)];
        words.forEach((w, i) => {
          const [open, close] = openers[i % Math.max(openers.length, 1)] || ['true', 'true'];
          lines.push(open, `\${t${i}:-${w}}`, close);
        });
        lines.push(secret);
        assert.equal(scan(`bash <<'EOF'\n${lines.join('\n')}\nEOF`).code, 'secret-read', lines.join(' | '));
        return true;
      },
    ), { ...PROPERTY_RUNS, numRuns: 40 });
  });
});

describe('regressions: #6749 — a lone `-` after env is an option (GNU: implies -i), so the debugger launch behind it is still read', () => {
  const LAUNCH = 'claude --agent gsd-debugger -p hi';
  const blocked = [
    ['lone dash then an assignment', `env - PATH="$PATH" ${LAUNCH}`],
    ['lone dash then two assignments', `env - A=1 PATH="$PATH" ${LAUNCH}`],
    ['-i then a lone dash', `env -i - PATH="$PATH" ${LAUNCH}`],
    ['a lone dash then -i', `env - -i PATH="$PATH" ${LAUNCH}`],
    ['lone dash then an absolute path', 'env - /abs/path/claude --agent gsd-debugger -p hi'],
    ['lone dash with no assignment', `env - ${LAUNCH}`],
    ['a leading assignment before env', `X=1 env - PATH="$PATH" ${LAUNCH}`],
    ['env behind sudo', `sudo env - PATH="$PATH" ${LAUNCH}`],
    ['an option with a value before the dash', `env -u X - ${LAUNCH}`],
    ['a chdir option before the dash', `env -C /tmp - ${LAUNCH}`],
    ['the dash before a -- that ends options', `env - -- ${LAUNCH}`],
    ['a no-value option after the dash', `env - -0 ${LAUNCH}`],
    ['env inside bash -c', `bash -c 'env - ${LAUNCH}'`],
  ];
  for (const [label, cmd] of blocked) {
    test(`blocks the debugger launch: ${label}`, () => {
      assertBlocked(runHook(bash(cmd)), label, { tool: 'Bash', code: 'debugger-cli-spawn' });
    });
  }

  test('property: any number of assignments after the lone dash still blocks', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom('A=1', 'B=two', 'PATH="$PATH"'), { maxLength: 4 }), (assigns) => {
        const cmd = ['env', '-', ...assigns, LAUNCH].join(' ');
        assertBlocked(runHook(bash(cmd)), cmd, { tool: 'Bash', code: 'debugger-cli-spawn' });
        return true;
      }),
      PROPERTY_RUNS,
    );
  });

  test('still blocks a secret read behind the lone dash', () => {
    assertBlocked(runHook(bash('env - cat .env')), 'env - cat .env', { tool: 'Bash', code: 'secret-read' });
  });

  const allows = [
    ['another agent behind the lone dash', 'env - PATH="$PATH" claude --agent gsd-planner -p hi'],
    ['a lone dash after the command word', 'env - cat -'],
    ['env -- followed by a dash as the command name', `env -- - ${LAUNCH}`],
    ['a dash after an assignment is the command name', `env A=1 - ${LAUNCH}`],
  ];
  for (const [label, cmd] of allows) {
    test(`allows ${label}`, () => {
      assertAllowed(runHook(bash(cmd)), label);
    });
  }
});


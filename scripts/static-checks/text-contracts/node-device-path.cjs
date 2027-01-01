'use strict';

// #7877: no shipped text opens a device path from a Node program. `/dev/stdin`, `/dev/fd/N` and `/dev/tty` are names
// that Git Bash knows and Node on Windows does not: the program ends with ENOENT. Read a descriptor by its number,
// `readFileSync(0, …)`. Shell-only use (`cat /dev/stdin`, `bash /dev/fd/3`, `< /dev/tty`) is not a finding.
// Read: every .md file below the roots. Found: a quoted device path as the first argument of a file call, or as the value
// of a `const`, `let` or `var`. Not followed: a path built at run time, a fallback after `||`, or one passed in by argv.
//
// Second rule, for the shipped text, the product code and the workflows: a `readFile` or `readFileSync` call whose first
// argument begins with standard input (`0`, `process.stdin.fd`, `/dev/stdin`, `/dev/fd/0`, or a name declared as `0` or
// `process.stdin.fd`) and that has a second argument is refused, unless that argument parses and is known to carry no
// encoding: `null`, `undefined`, or an object literal without `encoding` and without a spread. What does not parse is
// refused. Node overflows a buffer on such a read when a pipe delivers more than 64 KiB in short reads
// (nodejs/node#66341). Read the bytes, then call `.toString("utf8")`. A `…` in place of the argument is prose, not a
// call. Not followed: a first argument that begins with anything else (a parameter, another name, a parenthesis), a
// name declared after a comma (`const a = 1, fd = 0`), a file call under another name, stream reads, and tests and docs.

const espree = require('espree');

const MARKDOWN_ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'pi'];

const CALLS = '\\b(?:readFileSync|readFile|writeFileSync|writeFile|appendFileSync|openSync|createReadStream|createWriteStream)|\\.open';
const DECLARATION = '\\b(?:const|let|var)\\s{1,20}[\\w$]{1,80}\\s{0,20}=';
const DEVICE_OPEN = new RegExp(
  `(?:(?:${CALLS})\\s{0,20}\\(|${DECLARATION})\\s{0,20}\\\\?(['"\`])/dev/(?:stdin|stdout|stderr|tty|fd/\\d{1,10})\\\\?\\1`,
  'g',
);

// The product code that runs on a user machine and the workflows, by directory and file suffix; and the two launchers without a suffix.
const CODE_ROOTS = [['bin', '.js'], ['hooks', '.js'], ['hooks', '.cjs'], ['hooks', '.sh'], ['src', '.cts'], ['scripts', '.cjs'],
  ['scripts', '.js'], ['scripts', '.sh'], ['gsd-core/bin', '.cjs'], ['gsd-core/bin', '.sh'], ['.github/workflows', '.yml']];
const LAUNCHERS = ['gsd-core/bin/gsd_exec', 'gsd-core/bin/gsd_run'];

const FILE_READ = /\breadFile(?:Sync)?\s{0,20}\(/g;
const STDIN_NAME = /\b(?:const|let|var)\s{1,20}([\w$]{1,80})(?:\s{0,20}:\s{0,20}[\w$]{1,80})?\s{0,20}=\s{0,20}(?:0(?![\w.])|process\.stdin\.fd\b)/g;

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** The 1-based lines of `text` on which a program opens a device path. */
function deviceOpenLines(text) {
  return [...text.matchAll(DEVICE_OPEN)].map((match) => lineOf(text, match.index));
}

// Standard input at the start of a first argument, under any quoting.
const STDIN_VALUE = ['0(?![\\w.])', 'process\\.stdin\\.fd\\b', '["\'`\\\\]{1,8}/dev/(?:stdin|fd/0)(?![\\w/])'];

/** The text after the first argument when the call has a second one; '' when it has none; null when no end is found. */
function secondArgument(text) {
  let depth = 0;
  for (let index = 0; index < Math.min(text.length, 200); index += 1) {
    const char = text[index];
    if ('([{'.includes(char)) depth += 1;
    else if (depth > 0 && ')]}'.includes(char)) depth -= 1;
    else if (depth === 0 && char === ')') return '';
    else if (depth === 0 && char === ',') return text.slice(index + 1).trimStart();
  }
  return null;
}

const isNothing = (node) => (node.type === 'Literal' && node.raw === 'null') || (node.type === 'Identifier' && node.name === 'undefined');

const carriesNoEncoding = (node) => isNothing(node)
  || (node.type === 'ObjectExpression' && node.properties.every((property) => property.type === 'Property' && !property.computed
    && ((property.key.name ?? property.key.value) !== 'encoding' || isNothing(property.value))));

// The second argument, parsed: the shortest text up to a ")" that makes a call. Shell escapes are removed.
function parsedArgument(text) {
  let end = text.indexOf(')');
  for (let tries = 0; tries < 40 && end !== -1 && end < 1000; tries += 1) {
    const code = `call(${text.slice(0, end + 1)}`.replace(/\\(["'`$])/g, '$1');
    try {
      return espree.parse(code, { ecmaVersion: 'latest' }).body[0].expression.arguments?.[0] ?? null;
    } catch {
      end = text.indexOf(')', end + 1);
    }
  }
  return null;
}

/** The 1-based lines of `text` on which a program reads standard input with an encoding. */
function encodedStdinLines(text) {
  const names = [...text.matchAll(STDIN_NAME)].map((match) => `${match[1].replaceAll('$', '\\$')}(?![\\w$.([])`);
  const stdin = new RegExp(`^\\s*(?:${[...STDIN_VALUE, ...names].join('|')})`);
  return [...text.matchAll(FILE_READ)].filter((match) => {
    const rest = text.slice(match.index + match[0].length, match.index + match[0].length + 1200);
    const first = stdin.exec(rest);
    if (!first) return false;
    const second = secondArgument(rest.slice(first[0].length));
    if (second === null) return true;
    if (second === '' || second.startsWith(')') || second.startsWith('…')) return false; // none, a trailing comma, prose
    const node = parsedArgument(second);
    return node === null || !carriesNoEncoding(node);
  }).map((match) => lineOf(text, match.index));
}

const verdict = (lines) => lines.length === 0 || `line ${lines.join(', ')}`;
const ENCODED = 'a program reads standard input with an encoding (nodejs/node#66341); read the bytes, then toString("utf8")';

module.exports = {
  id: 'node-device-path',
  issue: '#7877',
  deviceOpenLines,
  encodedStdinLines,
  check(ctx) {
    for (const root of MARKDOWN_ROOTS) {
      for (const rel of ctx.list(root, '.md', 'the shipped text is scanned for device paths')) {
        ctx.doc(rel)
          .satisfies((text) => verdict(deviceOpenLines(text)),
            'a program opens a /dev path that Node on Windows does not have; read the descriptor by number')
          .satisfies((text) => verdict(encodedStdinLines(text)), ENCODED);
      }
    }
    const code = CODE_ROOTS.flatMap(([root, suffix]) => ctx.list(root, suffix, 'the product code and the workflows are scanned for stdin reads'));
    // `hooks/dist/` is a copy of `hooks/` that the build writes.
    for (const rel of [...code.filter((file) => !file.startsWith('hooks/dist/')), ...LAUNCHERS]) ctx.doc(rel).satisfies((text) => verdict(encodedStdinLines(text)), ENCODED);
  },
};

'use strict';

// #7877: no shipped text opens a device path from a Node program. `/dev/stdin`, `/dev/fd/N` and `/dev/tty` are names
// that Git Bash knows and Node on Windows does not: the program ends with ENOENT. Read a descriptor by its number,
// `readFileSync(0, …)`. Shell-only use (`cat /dev/stdin`, `bash /dev/fd/3`, `< /dev/tty`) is not a finding.
// Read: every .md file below the roots. Found: a quoted device path as the first argument of a file call, or as the value
// of a `const`, `let` or `var`. Not followed: a path built at run time, a fallback after `||`, or one passed in by argv.
//
// Second rule, for the shipped text and the product code: no `readFile` or `readFileSync` call takes standard input
// (descriptor 0 or `/dev/stdin`) with an encoding. Node overflows a buffer there when a pipe delivers more than 64 KiB in short reads (nodejs/node#66341).
// Read the bytes, then call `.toString("utf8")`. Each call is parsed. Not followed: an encoding held in a variable, a
// descriptor that reaches the call as a parameter, and a file call under another name.

const espree = require('espree');

const MARKDOWN_ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'pi'];

const CALLS = '\\b(?:readFileSync|readFile|writeFileSync|writeFile|appendFileSync|openSync|createReadStream|createWriteStream)|\\.open';
const DECLARATION = '\\b(?:const|let|var)\\s{1,20}[\\w$]{1,80}\\s{0,20}=';
const DEVICE_OPEN = new RegExp(
  `(?:(?:${CALLS})\\s{0,20}\\(|${DECLARATION})\\s{0,20}\\\\?(['"\`])/dev/(?:stdin|stdout|stderr|tty|fd/\\d{1,10})\\\\?\\1`,
  'g',
);

// The product code that runs on a user machine, by directory and file suffix; and the two launchers without a suffix.
const CODE_ROOTS = [['bin', '.js'], ['hooks', '.js'], ['hooks', '.cjs'], ['hooks', '.sh'], ['src', '.cts'], ['scripts', '.cjs'],
  ['scripts', '.js'], ['scripts', '.sh'], ['gsd-core/bin', '.cjs'], ['gsd-core/bin', '.sh']];
const LAUNCHERS = ['gsd-core/bin/gsd_exec', 'gsd-core/bin/gsd_run'];

const FILE_READ = /\breadFile(?:Sync)?\s{0,20}\(/g;
const STDIN_NAME = /\b(?:const|let|var)\s{1,20}([\w$]{1,80})\s{0,20}=\s{0,20}(?:0(?![\w.])|process\.stdin\.fd\b)/g;

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

/** The 1-based lines of `text` on which a program opens a device path. */
function deviceOpenLines(text) {
  return [...text.matchAll(DEVICE_OPEN)].map((match) => lineOf(text, match.index));
}

// The call that begins at `start`, parsed: the shortest text up to a ")" that is a program. Shell escapes are removed.
function callAt(text, start) {
  let end = text.indexOf(')', start);
  for (let tries = 0; tries < 40 && end !== -1 && end - start < 1000; tries += 1) {
    const code = text.slice(start, end + 1).replace(/\\(["'`$])/g, '$1');
    try {
      return espree.parse(code, { ecmaVersion: 'latest' }).body[0].expression;
    } catch {
      end = text.indexOf(')', end + 1);
    }
  }
  return null;
}

const isStdin = (node, names) =>
  (node?.type === 'Literal' && (node.value === 0 || node.value === '/dev/stdin'))
  || (node?.type === 'Identifier' && names.has(node.name))
  || (node?.type === 'MemberExpression' && node.property.name === 'fd' && node.object.property?.name === 'stdin'
    && node.object.object?.name === 'process');

const isEncoding = (node) =>
  (node?.type === 'Literal' && typeof node.value === 'string')
  || node?.type === 'TemplateLiteral'
  || (node?.type === 'ObjectExpression' && node.properties.some((property) =>
    (property.key?.name ?? property.key?.value) === 'encoding'
    && property.value.value !== null && property.value.name !== 'undefined'));

/** The 1-based lines of `text` on which a program reads standard input with an encoding. */
function encodedStdinLines(text) {
  const names = new Set([...text.matchAll(STDIN_NAME)].map((match) => match[1]));
  return [...text.matchAll(FILE_READ)].filter((match) => {
    const call = callAt(text, match.index);
    return call?.type === 'CallExpression' && isStdin(call.arguments[0], names) && isEncoding(call.arguments[1]);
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
    const code = CODE_ROOTS.flatMap(([root, suffix]) => ctx.list(root, suffix, 'the product code is scanned for stdin reads'));
    // `hooks/dist/` is a copy of `hooks/` that the build writes.
    for (const rel of [...code.filter((file) => !file.startsWith('hooks/dist/')), ...LAUNCHERS]) ctx.doc(rel).satisfies((text) => verdict(encodedStdinLines(text)), ENCODED);
  },
};

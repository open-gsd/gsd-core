'use strict';

// #7877: no shipped text opens a device path from a Node program. `/dev/stdin`, `/dev/fd/N` and `/dev/tty` are names
// that Git Bash knows and Node on Windows does not: the program ends with ENOENT. Read a descriptor by its number,
// `readFileSync(0, …)`. Shell-only use (`cat /dev/stdin`, `bash /dev/fd/3`, `< /dev/tty`) is not a finding.
// Read: every .md file below the roots. Found: a quoted device path as the first argument of a file call, or as the value
// of a `const`, `let` or `var`. Not followed: a path built at run time, a fallback after `||`, or one passed in by argv.

const MARKDOWN_ROOTS = ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'pi'];

const CALLS = '\\b(?:readFileSync|readFile|writeFileSync|writeFile|appendFileSync|openSync|createReadStream|createWriteStream)|\\.open';
const DECLARATION = '\\b(?:const|let|var)\\s{1,20}[\\w$]{1,80}\\s{0,20}=';
const DEVICE_OPEN = new RegExp(
  `(?:(?:${CALLS})\\s{0,20}\\(|${DECLARATION})\\s{0,20}\\\\?(['"\`])/dev/(?:stdin|stdout|stderr|tty|fd/\\d{1,10})\\\\?\\1`,
  'g',
);

/** The 1-based lines of `text` on which a program opens a device path. */
function deviceOpenLines(text) {
  return [...text.matchAll(DEVICE_OPEN)].map((match) => text.slice(0, match.index).split('\n').length);
}

module.exports = {
  id: 'node-device-path',
  issue: '#7877',
  deviceOpenLines,
  check(ctx) {
    for (const root of MARKDOWN_ROOTS) {
      for (const rel of ctx.list(root, '.md', 'the shipped text is scanned for device paths')) {
        ctx.doc(rel).satisfies((text) => {
          const lines = deviceOpenLines(text);
          return lines.length === 0 || `line ${lines.join(', ')}`;
        }, 'a program opens a /dev path that Node on Windows does not have; read the descriptor by number');
      }
    }
  },
};

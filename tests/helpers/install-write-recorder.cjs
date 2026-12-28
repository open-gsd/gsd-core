'use strict';

/**
 * #7472: preloaded into an installer process with NODE_OPTIONS=--require. Records every file
 * the process writes, and whether the write ran under applyPlannedFiles. The log goes to
 * GSD_WRITE_RECORD as JSON when the process exits.
 */

const fs = require('node:fs');
const path = require('node:path');

const logFile = process.env.GSD_WRITE_RECORD;
if (logFile) {
  const writes = [];
  const record = (op, dest) => {
    if (typeof dest !== 'string') return;
    writes.push({ op, path: path.resolve(dest), applied: /\bapplyPlannedFiles\b/.test(new Error().stack) });
  };
  // A recursive copy writes the files of its source, so those are what gets recorded.
  const recordCopied = (source, dest) => {
    if (fs.lstatSync(source).isDirectory()) {
      for (const entry of fs.readdirSync(source)) recordCopied(path.join(source, entry), path.join(dest, entry));
    } else record('cpSync', dest);
  };
  const wrap = (name, destIndex) => {
    const real = fs[name];
    fs[name] = function recorded(...args) {
      const out = real.apply(this, args);
      if (name === 'cpSync') recordCopied(args[0], args[1]);
      else record(name, args[destIndex]);
      return out;
    };
  };
  Error.stackTraceLimit = 50;
  wrap('writeFileSync', 0);
  wrap('appendFileSync', 0);
  wrap('copyFileSync', 1);
  wrap('cpSync', 1);
  wrap('renameSync', 1);
  wrap('symlinkSync', 1);
  // openSync writes when its flags create, truncate or append; a read is not recorded.
  const realOpen = fs.openSync;
  const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT;
  fs.openSync = function recorded(...args) {
    const out = realOpen.apply(this, args);
    const flags = args[1] ?? 'r';
    const forWriting = typeof flags === 'number' ? (flags & writeBits) !== 0 : /[wa+]/.test(flags);
    if (forWriting) record('openSync', args[0]);
    return out;
  };
  const realWrite = fs.writeFileSync;
  process.on('exit', () => {
    // The log write itself is not recorded: it uses the list as it stood before.
    realWrite(logFile, JSON.stringify(writes.slice()));
  });
}

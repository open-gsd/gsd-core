'use strict';

/**
 * Replace the listing of one directory for the length of a test; every other
 * path reads the disk. `t.mock` restores `fs.readdirSync` afterwards.
 */

const fs = require('node:fs');
const path = require('node:path');

// `answer` gets a function that does the real listing.
function mockListing(t, dir, answer) {
  const real = fs.readdirSync;
  const targets = [path.resolve(dir), fs.realpathSync(dir)];
  t.mock.method(fs, 'readdirSync', (p, ...rest) => (
    typeof p === 'string' && targets.includes(path.resolve(p))
      ? answer(() => real(p, ...rest))
      : real(p, ...rest)
  ));
}

// The listing answers in the order of `order`.
const listAs = (t, dir, order) => mockListing(t, dir, (read) => read()
  .sort((a, b) => order.indexOf(a.name ?? a) - order.indexOf(b.name ?? b)));

// The listing throws an error with this code.
const failListing = (t, dir, code) => mockListing(t, dir, () => {
  throw Object.assign(new Error(code), { code });
});

module.exports = { mockListing, listAs, failListing };

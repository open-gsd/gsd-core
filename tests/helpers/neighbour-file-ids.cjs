'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const BASE = (32n << 48n) | 4096n;

/**
 * Simulates two Windows files whose 64-bit ids differ by 1 and so are one Number, with `checked` able to open `swapped`.
 * For the file id comparisons of #4863 and #7122.
 */
function withNeighbourFileIds(t, checked, swapped) {
  const { lstatSync, fstatSync, openSync } = fs;
  assert.equal(Number(BASE), Number(BASE + 1n), 'precondition: the two ids are one Number');
  const fakes = [
    { real: lstatSync(checked, { bigint: true }), ino: BASE },
    { real: lstatSync(swapped, { bigint: true }), ino: BASE + 1n },
  ];
  const disguise = (st, exact, opts) => {
    const hit = fakes.find((f) => f.real.dev === exact.dev && f.real.ino === exact.ino);
    if (hit === undefined) return st;
    const ino = opts?.bigint ? hit.ino : Number(hit.ino);
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino });
  };
  let swapping = false;

  t.mock.method(fs, 'lstatSync', (p, opts) => {
    const st = lstatSync(p, opts);
    if (st === undefined) return st;
    return disguise(st, lstatSync(p, { ...opts, bigint: true }), opts);
  });
  t.mock.method(fs, 'fstatSync', (fd, opts) => disguise(fstatSync(fd, opts), fstatSync(fd, { bigint: true }), opts));
  t.mock.method(fs, 'openSync', (p, ...rest) =>
    openSync(swapping && path.resolve(String(p)) === path.resolve(checked) ? swapped : p, ...rest));

  return {
    swap(on) {
      swapping = on;
    },
  };
}

module.exports = { withNeighbourFileIds };

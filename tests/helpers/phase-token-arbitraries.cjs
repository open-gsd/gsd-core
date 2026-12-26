'use strict';

// Phase-token arbitraries shared by the PHASE_TOKEN_RE unit tests and the positional-bind process tests (#4030).
const fc = require('./fast-check-setup.cjs');

const digit = fc.integer({ min: 0, max: 9 }).map(String);
const upper = fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
const numeric = fc.tuple(
  fc.array(digit, { minLength: 1, maxLength: 3 }).map((d) => d.join('')),
  fc.option(upper, { nil: '' }),
  fc.array(fc.array(digit, { minLength: 1, maxLength: 2 }).map((d) => d.join('')), { maxLength: 2 }),
).map(([n, l, subs]) => n + l + subs.map((x) => `.${x}`).join(''));
const prefixed = fc.tuple(
  upper,
  fc.array(fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'.split('')), { maxLength: 6 }),
  fc.integer({ min: 0, max: 99 }),
).map(([u, rest, n]) => `${u}${rest.join('')}-${String(n).padStart(2, '0')}`);
const wide = fc.tuple(
  fc.constantFrom(...'AZaz09'.split('')),
  fc.array(fc.constantFrom(...'AZaz09._-'.split('')), { maxLength: 63 }),
).map(([h, t]) => h + t.join(''));

module.exports = { numeric, prefixed, wide };

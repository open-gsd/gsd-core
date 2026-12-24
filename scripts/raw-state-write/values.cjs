'use strict';

/**
 * What a string expression can be: the END of the string, with a mark where its
 * text is not known. Read by `./write.cjs`.
 *
 * Read as a path, a value is its segments: split at `/` and `\`, empty and `.`
 * segments dropped, `..` cancelling the one before it. Only the last one decides
 * whether the path names STATE.md. An unknown text holds no separator, except
 * where it is a segment of its own.
 */

const { escapeRegex } = require('../../gsd-core/bin/lib/pattern.cjs');

const KEPT_CHARS = 64;
const KEPT_VALUES = 64;
// Longer than `/STATE.md`, the most that can decide whether a value names it.
const DECIDING_CHARS = 10;
// Stands for any text.
const ANY = '\uE000';
// Stands for text that no STATE.md path can contain at that place.
const OTHER = '\u0000';

function text(end) {
  const short = end.length > KEPT_CHARS ? ANY + end.slice(1 - KEPT_CHARS) : end;
  return { end: short, whole: !short.includes(ANY) };
}
const UNKNOWN = text(ANY);
const STATE_PATH = text(`${ANY}/STATE.md`);
const SEPARATOR = text('/');
/** Stands for values that were dropped, any of which might name STATE.md. */
const LOST = { ...UNKNOWN, lost: true };

/** The segment the path ends in, or '' where `..` leaves only a directory. */
function lastSegment(end) {
  const segments = [];
  // The last of `segments` is what a `..` left, so it is a directory.
  let directory = false;
  // A `..` has cancelled an unknown segment, which need not have been one name.
  let unsure = false;
  for (const segment of end.split(/[\\/]/)) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') {
      segments.push(segment);
      directory = false;
      continue;
    }
    const cancelled = segments.pop();
    unsure ||= !directory && Boolean(cancelled?.includes(ANY));
    directory = true;
  }
  const last = segments.at(-1) ?? '';
  // Also where it is what would be left had a cancelled unknown been one name.
  if (!directory || isStateSegment(last)) return last;
  if (unsure) return ANY;
  return last.includes(ANY) ? '' : last;
}

const isStateSegment = (segment) => segment === 'STATE.md' || segment === `${ANY}STATE.md`;

/** STATE.md by name, whatever unknown text stands before it. */
const namesState = (value) => isStateSegment(lastSegment(value.end));

/** The unknown text of this value could still make it STATE.md. */
function isOpen(value) {
  if (value.lost) return true;
  const segment = lastSegment(value.end);
  if (!segment.includes(ANY)) return false;
  const known = segment.split(ANY).map(escapeRegex);
  return new RegExp(`^${known.join('.*')}$`).test('STATE.md');
}

function unique(values) {
  const byKey = new Map();
  for (const value of values) byKey.set(`${Boolean(value.lost)}:${value.end}`, value);
  return [...byKey.values()];
}

/** "Nothing known" spelled as one unknown value. */
const oneOrMore = (values) => (values.length > 0 ? values : [UNKNOWN]);

/** `a + b`. */
function concatOne(a, b) {
  if (b.lost) return b;
  const sum = text((a.end + b.end).replaceAll(ANY + ANY, ANY));
  return a.lost && isOpen(sum) ? { ...sum, lost: true } : sum;
}

const basename = (value) => (value.lost ? value : text(lastSegment(value.end)));

/** Only what can still decide the end `/STATE.md`. */
function shortened(value) {
  if (value.lost) return value;
  if (namesState(value)) return STATE_PATH;
  let start = value.end.length;
  while (start > 0 && `STAE.md/\\${ANY}`.includes(value.end[start - 1])) start -= 1;
  const rest = value.end.slice(start);
  if (rest.length > DECIDING_CHARS) return text(ANY + rest.slice(-DECIDING_CHARS));
  return text(start > 0 ? OTHER + rest : rest);
}

/** At most KEPT_VALUES of `values`; LOST takes the place of any that had to go. */
function kept(values) {
  if (values.length <= KEPT_VALUES) return values;
  const short = unique(values.map(shortened));
  if (short.length <= KEPT_VALUES) return short;
  const state = short.filter(namesState);
  return [...state, ...short.filter((value) => !namesState(value))].slice(0, KEPT_VALUES - 1).concat(LOST);
}

module.exports = {
  text,
  UNKNOWN,
  STATE_PATH,
  SEPARATOR,
  namesState,
  isOpen,
  unique,
  oneOrMore,
  concatOne,
  basename,
  kept,
};

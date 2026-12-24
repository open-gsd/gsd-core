'use strict';

/**
 * What a string expression can be: the known END of the string plus whether that
 * end is the whole string. Read by `./raw-state-write.cjs`.
 */

const KEPT_CHARS = 64;
const KEPT_VALUES = 64;
// Longer than `/STATE.md`, the most that can decide whether a value names it.
const DECIDING_CHARS = 10;
// Stands for text that no STATE.md path can contain at that place.
const OTHER = '\u0000';

const text = (end, whole = true) =>
  end.length > KEPT_CHARS ? { end: end.slice(-KEPT_CHARS), whole: false } : { end, whole };
const UNKNOWN = text('', false);
const STATE_PATH = text('STATE.md', false);
/** Stands for values that were dropped, any of which might name STATE.md. */
const LOST = { end: '', whole: false, lost: true };
const STATE_TARGET_RE = /(?:^|[\\/])STATE\.md$/;

const namesState = (value) => STATE_TARGET_RE.test(value.end);
/** The unknown start of this value could still complete `/STATE.md`. */
const isOpen = (value) => !value.whole && '/STATE.md'.endsWith(value.end);
const isEmptyText = (value) => value.whole && value.end === '';

function unique(values) {
  const byKey = new Map();
  for (const value of values) byKey.set(`${Boolean(value.lost)}:${value.whole}:${value.end}`, value);
  return [...byKey.values()];
}

/** "Nothing known" spelled as one unknown value. */
const oneOrMore = (values) => (values.length > 0 ? values : [UNKNOWN]);

/** `a + b`: when the start of `b` is unknown, nothing before it is at the end. */
function concatOne(a, b) {
  if (!b.whole) return b;
  const joinedValue = text(a.end + b.end, a.whole);
  return a.lost && isOpen(joinedValue) ? { ...joinedValue, lost: true } : joinedValue;
}

const trimSeparators = (value) => {
  let length = value.end.length;
  while (length > 1 && (value.end[length - 1] === '/' || value.end[length - 1] === '\\')) length -= 1;
  return length === value.end.length ? value : { ...value, end: value.end.slice(0, length) };
};

const lastSegment = (end) => end.slice(Math.max(end.lastIndexOf('/'), end.lastIndexOf('\\')) + 1);

/** The path `join` gives when `value` is its last non-empty part. */
function joined(value) {
  if (value.lost) return value;
  const trimmed = trimSeparators(value);
  const segment = lastSegment(trimmed.end);
  // `..` names a directory, so it is known not to be STATE.md.
  if (segment === '..') return text('/..', false);
  if (segment === '.' || (trimmed.end === '' && !trimmed.whole)) return UNKNOWN;
  return trimmed.whole ? text(`/${trimmed.end}`, false) : trimmed;
}

function basename(value) {
  if (value.lost) return value;
  const trimmed = trimSeparators(value);
  const segment = lastSegment(trimmed.end);
  return segment === trimmed.end ? trimmed : text(segment);
}

/** What `..` leaves when it takes away STATE.md or a name that is not known. */
const DIRECTORY = text('/..', false);

/**
 * One value of a `join` argument, read from the right. `skip` segments are still
 * to be cancelled by a `..` seen further right; `gone` says one of those already
 * cancelled was STATE.md. Returns `{ found }`, the end of the joined path, or
 * `{ state }` to go on with the argument before.
 */
function joinStep({ skip, gone }, value) {
  if (value.lost) return { found: value };
  if (isEmptyText(value)) return { state: { skip, gone } };
  const segments = value.end.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.');
  let left = segments.length;
  let pending = skip;
  let cancelled = gone;
  while (left > 0 && (pending > 0 || segments[left - 1] === '..')) {
    left -= 1;
    if (segments[left] === '..') pending += 1;
    else {
      pending -= 1;
      cancelled ||= STATE_TARGET_RE.test(segments[left]);
    }
  }
  if (left > 0) {
    if (cancelled) return { found: DIRECTORY };
    return { found: joined(left === segments.length ? value : text(segments.slice(0, left).join('/'), value.whole)) };
  }
  if (value.whole) return { state: { skip: pending, gone: cancelled } };
  return { found: pending > 0 || cancelled ? DIRECTORY : UNKNOWN };
}

/** The end when no argument is left of the ones read. */
const joinEnd = ({ skip, gone }) => (skip > 0 || gone ? DIRECTORY : text('.'));

/** Only what can still decide the end `/STATE.md`. */
function shortened(value) {
  if (value.lost) return value;
  let start = value.end.length;
  while (start > 0 && 'STAE.md/\\'.includes(value.end[start - 1])) start -= 1;
  const rest = value.end.slice(start);
  if (rest.length > DECIDING_CHARS) return { end: rest.slice(-DECIDING_CHARS), whole: false };
  return { end: start > 0 ? OTHER + rest : rest, whole: value.whole };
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
  STATE_TARGET_RE,
  namesState,
  isOpen,
  isEmptyText,
  unique,
  oneOrMore,
  concatOne,
  trimSeparators,
  joined,
  joinStep,
  joinEnd,
  basename,
  kept,
};

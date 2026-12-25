'use strict';

/** Whether the flags of an `open` call can only read. Read by `./write.cjs`. */

const ts = require('typescript');
const { unwrap, operatorOf, memberOf } = require('./bindings.cjs');

// `fs.constants` names that do not create, truncate or open for writing.
const HARMLESS = new Set([
  'O_NOFOLLOW', 'O_CLOEXEC', 'O_DIRECTORY', 'O_NONBLOCK', 'O_NOCTTY', 'O_SYNC', 'O_DSYNC', 'O_RSYNC',
  'O_SYMLINK', 'O_NOATIME', 'O_DIRECT',
]);
const READ_STRINGS = new Set(['r', 'rs', 'sr']);

/** `harmless`: nothing in it can write. `reads`: it says read-only itself. */
const READ = { harmless: true, reads: true };
const EXTRA = { harmless: true, reads: false };
const WRITE = { harmless: false, reads: false };

const either = (all) => ({ harmless: all.every((one) => one.harmless), reads: all.every((one) => one.reads) });
const isZero = (node) => ts.isNumericLiteral(node) && node.text === '0';

function constant(name) {
  if (name === 'O_RDONLY') return READ;
  if (HARMLESS.has(name)) return EXTRA;
  return name?.startsWith('O_') ? WRITE : null;
}

/** Anything that cannot be told counts as a write. */
function flagsOf(expression, judge, seen) {
  judge.spend(1);
  const node = unwrap(expression);
  if (isZero(node)) return READ;
  if (ts.isStringLiteralLike(node)) return READ_STRINGS.has(node.text) ? READ : WRITE;
  if (ts.isConditionalExpression(node)) {
    return either([flagsOf(node.whenTrue, judge, seen), flagsOf(node.whenFalse, judge, seen)]);
  }
  const operator = operatorOf(node);
  if (operator === ts.SyntaxKind.BarToken) {
    const sides = [flagsOf(node.left, judge, seen), flagsOf(node.right, judge, seen)];
    return { harmless: sides.every((one) => one.harmless), reads: sides.some((one) => one.reads) };
  }
  // `constants.O_NONBLOCK ?? 0`: the 0 is for platforms that lack the flag.
  if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken) {
    const left = flagsOf(node.left, judge, seen);
    return isZero(unwrap(node.right)) ? left : either([left, flagsOf(node.right, judge, seen)]);
  }
  const member = memberOf(node);
  const named = constant(member ? member.key : node.text);
  if (named) return named;
  return ts.isIdentifier(node) ? ofVariable(node, judge, seen) : WRITE;
}

/** The expressions a term can stand for. */
function* sourcesOf(term) {
  if (term.type === 'expression') yield { node: term.node };
  else if (term.type === 'member') yield {};
  else if (term.type === 'either') for (const inner of term.terms) yield* sourcesOf(inner);
}

function ofVariable(node, judge, seen) {
  const binding = judge.bindings.resolve(node);
  if (seen.has(binding)) return READ;
  seen.add(binding);
  const sources = judge.reaching(binding, node).flatMap((record) => [...sourcesOf(record.term), ...unknownIn(record.term)]);
  const all = sources.map((source) => (source.node ? flagsOf(source.node, judge, seen) : WRITE));
  seen.delete(binding);
  return all.length > 0 ? either(all) : WRITE;
}

/** One entry when some part of the term is nothing that can be read. */
function unknownIn(term) {
  if (term.type === 'either') return term.terms.flatMap(unknownIn);
  return term.type === 'expression' || term.type === 'member' ? [] : [{}];
}

function opensForReading(flags, judge) {
  if (!flags || ts.isFunctionLike(flags)) return true;
  const found = flagsOf(flags, judge, new Set());
  return found.harmless && found.reads;
}

module.exports = { opensForReading };

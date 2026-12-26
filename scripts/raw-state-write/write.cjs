'use strict';

/**
 * Finds the `fs` calls in one TypeScript source whose target can be STATE.md
 * (#5279). Syntax tree only: no type checker, nothing followed across files and
 * no argument followed into a function.
 *
 * A string expression is judged by its set of possible values, each the END of
 * the string with a mark where its text is unknown, and asked as a path which
 * name it ends in. A variable holds what the assignments that can reach its use
 * put there.
 *
 * Anything that cannot be judged is a finding, never a pass.
 */

const ts = require('typescript');
const {
  STATE_PATH_NAME,
  Bindings,
  Reach,
  walk,
  unwrap,
  operatorOf,
  isAssignmentOperator,
  EITHER_SIDE,
  literalKey,
  memberOf,
  functionAround,
} = require('./bindings.cjs');
const {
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
} = require('./values.cjs');
const { Callees, TARGET_ARGUMENT, fsName } = require('./callees.cjs');
const { opensForReading } = require('./flags.cjs');
const { Containers } = require('./containers.cjs');

const WORK_LIMIT = 2_000_000;
// `fs` calls that give back content or other names, not the path they were given.
const FS_READS = new Set(['read', 'readFile', 'readdir', 'readlink']);
const DIRNAME = new Set(['dirname']);
const JOINS = new Set(['join', 'resolve']);
/** A value from somewhere that is not followed. */
const UNFOLLOWED = { type: 'unknown' };

class WorkLimitReached extends Error {}

// ─── Parsing ────────────────────────────────────────────────────────────────

/** `{ sourceFile }`, or `{ errorAt }` for source that has a syntax error. */
function parse(source) {
  const sourceFile = ts.createSourceFile('source.cts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  // Not part of TypeScript's public types, so its absence must not read as "no errors".
  const errors = sourceFile.parseDiagnostics;
  if (!Array.isArray(errors)) throw new Error('raw-state-write: TypeScript no longer reports parseDiagnostics');
  return errors.length > 0 ? { errorAt: errors[0].start } : { sourceFile };
}

/** Judges the expressions of one file, within that file's work limit. */
class Judge extends Containers {
  constructor(sourceFile) {
    super();
    this.bindings = new Bindings(sourceFile);
    this.work = 0;
    this.memos = { strings: new Map(), entries: new Map() };
    this.running = { strings: new Map(), entries: new Map() };
    this.depth = 0;
    // The outermost unfinished term the current computation ran into.
    this.cycleDepth = Infinity;
    // Results inside a cycle, kept only until the term that closes it is done.
    this.provisional = [];
    this.reaches = new Map();
    this.crossFunction = new Map();
    this.callees = new Callees(
      this.bindings,
      (amount) => this.spend(amount),
      (node) => this.knownText(node),
    );
  }

  spend(amount) {
    this.work += amount;
    if (this.work > WORK_LIMIT) throw new WorkLimitReached();
  }

  /**
   * Compute once per term. A term that needs itself gets nothing from that
   * inner request. A result that depends on an unfinished outer term is partial:
   * it is reused while that term is being computed and then thrown away.
   */
  memoized(kind, term, compute) {
    this.spend(1);
    const memo = this.memos[kind];
    const running = this.running[kind];
    const known = memo.get(term);
    if (known) {
      this.cycleDepth = Math.min(this.cycleDepth, known.partialBelow);
      return known.result;
    }
    if (running.has(term)) {
      this.cycleDepth = Math.min(this.cycleDepth, running.get(term));
      return [];
    }
    const depth = this.depth;
    const outer = this.cycleDepth;
    const mark = this.provisional.length;
    this.cycleDepth = Infinity;
    running.set(term, depth);
    this.depth += 1;
    const result = compute();
    this.depth -= 1;
    running.delete(term);
    const partialBelow = this.cycleDepth < depth ? this.cycleDepth : Infinity;
    memo.set(term, { result, partialBelow });
    if (partialBelow === Infinity) {
      for (const entry of this.provisional.splice(mark)) entry.memo.delete(entry.term);
    } else {
      for (let i = mark; i < this.provisional.length; i++) {
        const entry = this.provisional[i];
        entry.memo.get(entry.term).partialBelow = Math.min(entry.memo.get(entry.term).partialBelow, partialBelow);
      }
      this.provisional.push({ memo, term });
      this.spend(this.provisional.length - mark);
    }
    this.cycleDepth = Math.min(outer, partialBelow);
    return result;
  }

  /** The records whose value the name `use` can hold. */
  reaching(binding, use) {
    let reach = this.reaches.get(binding);
    if (!reach) this.reaches.set(binding, (reach = new Reach(binding.records, (amount) => this.spend(amount))));
    this.spend(binding.records.length);
    const home = binding.functionRoot;
    // Across functions the order of execution is not in the text.
    if (!this.crossFunction.has(binding)) {
      this.crossFunction.set(binding, binding.records.some((record) => functionAround(record.node) !== home));
    }
    const sameFunction = functionAround(use) === home && !this.crossFunction.get(binding);
    const { found, certain } = sameFunction ? reach.search(use, home) : { found: binding.records, certain: false };
    return binding.initial && !certain ? [...found, binding.initial] : [...found];
  }

  // ── Strings ──

  strings(term) {
    return this.memoized('strings', term, () => {
      const values = unique(this.computeStrings(term));
      this.spend(values.length);
      return kept(values);
    });
  }

  stringsOf(node) {
    return this.strings(this.bindings.expression(node));
  }

  /** The one string the expression is, or null. */
  knownText(node) {
    const values = this.stringsOf(node);
    return values.length === 1 && values[0].whole ? values[0].end : null;
  }

  concat(left, right) {
    const first = oneOrMore(left);
    const second = oneOrMore(right);
    this.spend(first.length * second.length);
    return kept(unique(first.flatMap((a) => second.map((b) => concatOne(a, b)))));
  }

  union(terms) {
    return terms.flatMap((term) => this.strings(term));
  }

  /** The values under `terms`; holding nothing that is followed is unknown. */
  held(terms) {
    return terms.length > 0 ? this.union(terms) : [UNKNOWN];
  }

  unionOf(...nodes) {
    return this.union(nodes.map((node) => this.bindings.expression(node)));
  }

  computeStrings(term) {
    switch (term.type) {
      case 'expression':
        return this.expressionStrings(term.node);
      case 'state':
        return [STATE_PATH];
      case 'text':
        return [text(term.text)];
      case 'concat':
        return this.concat(this.strings(term.left), this.strings(term.right));
      case 'either':
        return this.union(term.terms);
      case 'member':
        return this.held(this.lookup(term.base, term.key));
      case 'element':
        return this.held(this.elements(term.base));
      default:
        return [UNKNOWN];
    }
  }

  expressionStrings(node) {
    const inner = unwrap(node);
    if (inner !== node) return this.stringsOf(inner);
    if (ts.isStringLiteralLike(node)) return [text(node.text)];
    if (ts.isTemplateExpression(node)) return this.templateStrings(node);
    if (ts.isIdentifier(node)) return this.identifierStrings(node);
    if (ts.isConditionalExpression(node)) return this.unionOf(node.whenTrue, node.whenFalse);
    if (ts.isBinaryExpression(node)) return this.binaryStrings(node);
    if (ts.isCallExpression(node)) return this.callStrings(node);
    const member = memberOf(node);
    if (!member) return [UNKNOWN];
    if (member.key === STATE_PATH_NAME) return [STATE_PATH];
    return this.held(this.lookup(this.bindings.expression(member.object), member.key));
  }

  templateStrings(node) {
    let values = [text(node.head.text)];
    for (const span of node.templateSpans) {
      values = this.concat(this.concat(values, this.stringsOf(span.expression)), [text(span.literal.text)]);
    }
    return values;
  }

  identifierStrings(node) {
    if (node.text === STATE_PATH_NAME) return [STATE_PATH];
    const records = this.reaching(this.bindings.resolve(node), node);
    return this.held(records.map((record) => record.term));
  }

  binaryStrings(node) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.PlusToken) return this.sumStrings(node);
    if (operator === ts.SyntaxKind.PlusEqualsToken) {
      return this.concat(this.stringsOf(node.left), this.stringsOf(node.right));
    }
    if (EITHER_SIDE.has(operator)) return this.unionOf(node.left, node.right);
    if (operator === ts.SyntaxKind.CommaToken || isAssignmentOperator(operator)) return this.stringsOf(node.right);
    return [UNKNOWN];
  }

  /** `a + b + c …`, whose tree is as deep as the chain is long. */
  sumStrings(node) {
    const operands = [];
    let left = node;
    while (operatorOf(left) === ts.SyntaxKind.PlusToken) {
      operands.push(left.right);
      left = left.left;
    }
    let values = this.stringsOf(left);
    for (let i = operands.length - 1; i >= 0; i--) values = this.concat(values, this.stringsOf(operands[i]));
    return values;
  }

  callStrings(node) {
    const { expression: callee, arguments: args } = node;
    const helpers = new Set();
    const modelled = this.callees.pathHelpers(callee).flatMap((name) => {
      const values = this.pathStrings(name, args);
      if (values) helpers.add(name);
      return values ?? [];
    });
    // Unless the callee is certainly one of these helpers, it may return anything.
    if (modelled.length > 0) {
      return this.callees.isCertainly(callee, 'path', helpers) ? modelled : [...modelled, UNKNOWN];
    }
    const isRealpath = this.callees.calledNames(callee).some((name) => fsName(name) === 'realpath');
    if (isRealpath && args.length > 0) return this.stringsOf(args[0]);
    if (ts.isIdentifier(callee) && callee.text === 'String' && args.length === 1) return this.stringsOf(args[0]);
    const member = memberOf(callee);
    if (member && (member.key === 'toString' || member.key === 'trim')) return this.stringsOf(member.object);
    if (member && member.key === 'get' && args.length === 1) {
      return this.held(this.lookup(this.bindings.expression(member.object), literalKey(args[0])));
    }
    return this.held(this.returned(callee));
  }

  /** The values of a `path` helper, or null when it is not one that is modelled. */
  pathStrings(name, args) {
    const first = () => (args.length > 0 ? this.stringsOf(args[0]) : [UNKNOWN]);
    switch (name) {
      case 'join':
      case 'resolve':
        return this.joinStrings(args);
      case 'normalize':
      case 'toNamespacedPath':
        return first();
      case 'basename':
        return args.length === 1 ? first().map(basename) : [UNKNOWN];
      case 'dirname':
        return [UNKNOWN];
      case 'format':
        return this.formatStrings(args[0]);
      default:
        return null;
    }
  }

  /** `path.format({ dir, base })`; without a `base` the name is not followed. */
  formatStrings(argument) {
    const base = argument && this.lookupBase(argument);
    return base && base.length > 0 ? this.union(base) : [UNKNOWN];
  }

  lookupBase(argument) {
    return this.entriesOf(argument).filter((entry) => entry.key === 'base').map((entry) => entry.term);
  }

  joinStrings(args) {
    let values = [text('.')];
    for (const argument of args) {
      const part = ts.isSpreadElement(argument) ? [UNKNOWN] : this.stringsOf(argument);
      values = this.concat(this.concat(values, [SEPARATOR]), part);
    }
    return values;
  }

  /** The terms of everything a call of a function in this file can return. */
  returned(callee) {
    if (!ts.isIdentifier(callee)) return [];
    const terms = [];
    const collect = (node) => {
      this.spend(1);
      if (ts.isReturnStatement(node) && node.expression) terms.push(this.bindings.expression(node.expression));
      if (!ts.isFunctionLike(node)) node.forEachChild(collect);
    };
    const { functions, only } = this.callees.functionsOf(callee);
    // It returns something else unless every value it has is a function of this file.
    if (functions.length > 0 && !only) terms.push(UNFOLLOWED);
    for (const fn of functions) {
      if (!fn.body) continue;
      if (ts.isBlock(fn.body)) fn.body.forEachChild(collect);
      else terms.push(this.bindings.expression(fn.body));
    }
    return terms;
  }

  // ── Calls ──

  /** The expressions a call can write to: one for each write it can be. */
  writeTargets(call) {
    const args = call.arguments;
    const targets = this.callees.calledNames(call.expression).map((called) => {
      const name = fsName(called);
      const index = TARGET_ARGUMENT.get(name);
      if (index === undefined) return null;
      if (args.length <= index || args.slice(0, index + 1).some(ts.isSpreadElement)) return null;
      return name === 'open' && opensForReading(args[1], this) ? null : args[index];
    });
    return [...new Set(targets.filter(Boolean))];
  }

  /** A function of this file whose every returned value is known, and not STATE.md. */
  returnsElsewhere(call) {
    const { expression: callee } = call;
    if (!ts.isIdentifier(callee) || this.callees.functionsOf(callee).functions.length === 0) return false;
    const values = this.stringsOf(call);
    return values.length > 0 && !values.some((value) => value.lost || isOpen(value) || namesState(value));
  }

  /** A call, or a member of it, whose result is not the path written in it. */
  knownOtherwise(node) {
    if (!ts.isCallExpression(node)) return false;
    const { expression: callee } = node;
    if (this.returnsElsewhere(node)) return true;
    const member = memberOf(callee);
    if (member?.key === 'parse' && ts.isIdentifier(member.object) && member.object.text === 'JSON') return true;
    if (this.callees.isCertainly(callee, 'fs', FS_READS) || this.callees.isCertainly(callee, 'path', DIRNAME)) return true;
    // A join that is known to end elsewhere, `..` included.
    return this.callees.isCertainly(callee, 'path', JOINS) && !this.stringsOf(node).some((v) => isOpen(v) || namesState(v));
  }

  /** Whether the expression, as written, names the state path. */
  mentionsStatePath(expression) {
    const pending = [expression];
    while (pending.length > 0) {
      const node = pending.pop();
      this.spend(1);
      if (ts.isTypeNode(node) || this.knownOtherwise(node)) continue;
      if (this.isStatePathWord(node)) return true;
      if (ts.isPropertyAccessExpression(node)) pending.push(node.expression);
      else if (ts.isPropertyAssignment(node)) pending.push(node.initializer);
      // The condition picks the target and is no part of it.
      else if (ts.isConditionalExpression(node)) pending.push(node.whenTrue, node.whenFalse);
      else node.forEachChild((child) => void pending.push(child));
    }
    return false;
  }

  isStatePathWord(node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      return namesState(text(node.text));
    }
    if (ts.isPropertyAccessExpression(node)) return node.name.text === STATE_PATH_NAME;
    return ts.isIdentifier(node) && this.stringsOf(node).some(namesState);
  }

  /**
   * 'state', 'unresolved' or null for one target. A value that is known decides;
   * where some value is not, what the call says decides.
   */
  judge(target) {
    const values = this.stringsOf(target);
    if (values.some(namesState)) return 'state';
    if (values.some((value) => value.lost)) return 'unresolved';
    const open = values.length === 0 || values.some(isOpen);
    return open && this.mentionsStatePath(target) ? 'state' : null;
  }

  /** `judge` of what the call writes to, or null when it writes no file. */
  verdict(call) {
    this.spend(1);
    const kinds = this.writeTargets(call).map((target) => this.judge(target));
    return kinds.find((kind) => kind === 'state') ?? kinds.find(Boolean) ?? null;
  }
}

// ─── Entry points ───────────────────────────────────────────────────────────

/** `position -> 1-based line`, counting `\n` only, from one pass over the source. */
function lineNumbers(source) {
  const starts = [0];
  for (let at = source.indexOf('\n'); at >= 0; at = source.indexOf('\n', at + 1)) starts.push(at + 1);
  return (position) => {
    let low = 0;
    let high = starts.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (starts[middle] <= position) low = middle;
      else high = middle;
    }
    return low + 1;
  };
}

function findInTree(source, sourceFile) {
  const judge = new Judge(sourceFile);
  const lineAt = lineNumbers(source);
  const found = [];
  let call;
  const report = (kind) => found.push({ line: lineAt(call.getStart(sourceFile)), kind });
  try {
    walk(sourceFile, (node) => {
      if (!ts.isCallExpression(node)) return;
      call = node;
      const kind = judge.verdict(node);
      if (kind) report(kind);
    });
  } catch (error) {
    if (!(error instanceof WorkLimitReached)) throw error;
    // The rest of the file is not judged, so the file is reported where it stopped.
    report('unresolved');
  }
  return found;
}

/**
 * `[{ line, kind }]` in source order. `kind`: `state` (the target can be
 * STATE.md), `unparsed` (syntax error, or too deep to read) or `unresolved`
 * (the file's work limit was reached, or too many values to keep).
 */
function findRawWrites(source) {
  try {
    const { sourceFile, errorAt } = parse(source);
    return sourceFile ? findInTree(source, sourceFile) : [{ line: lineNumbers(source)(errorAt), kind: 'unparsed' }];
  } catch (error) {
    // Deeply nested source overflows the stack, in the parser or in a walk here.
    if (!(error instanceof RangeError)) throw error;
    return [{ line: 1, kind: 'unparsed' }];
  }
}

/** Whether the value of one expression, taken alone, can be STATE.md. */
function canBeStatePath(expression) {
  const { sourceFile } = parse(`(${expression}\n);`);
  // Text that is not an expression cannot be judged, so it is not cleared.
  if (!sourceFile) return true;
  return new Judge(sourceFile).judge(sourceFile.statements[0].expression) !== null;
}

module.exports = { findRawWrites, canBeStatePath };

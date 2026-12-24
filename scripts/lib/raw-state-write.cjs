'use strict';

/**
 * Finds the `fs` calls in one TypeScript source whose target can be STATE.md
 * (#5279). Syntax tree only: no type checker, nothing followed across files and
 * no argument followed into a function.
 *
 * A string expression is judged by its set of possible values, each the known
 * END of the string plus whether that end is the whole string. A variable holds
 * what the assignments that can reach its use put there.
 *
 * Anything that cannot be judged is a finding, never a pass.
 */

const ts = require('typescript');
const {
  STATE_PATH_NAME,
  Bindings,
  Reach,
  childrenOf,
  walk,
  unwrap,
  operatorOf,
  isAssignmentOperator,
  EITHER_SIDE,
  literalKey,
  propertyKey,
  memberOf,
  functionAround,
} = require('./raw-state-bindings.cjs');

const WORK_LIMIT = 2_000_000;
const KEPT_CHARS = 64;
const KEPT_VALUES = 64;

const text = (end, whole = true) =>
  end.length > KEPT_CHARS ? { end: end.slice(-KEPT_CHARS), whole: false } : { end, whole };
const UNKNOWN = text('', false);
const STATE_PATH = text('STATE.md', false);
const STATE_TARGET_RE = /(?:^|[\\/])STATE\.md$/;

// Method name (without `Sync`) -> index of the argument that is written to.
const TARGET_ARGUMENT = new Map([
  ['writeFile', 0], ['appendFile', 0], ['truncate', 0], ['createWriteStream', 0], ['open', 0],
  ['rename', 1], ['copyFile', 1], ['cp', 1], ['link', 1], ['symlink', 1],
]);

const fsName = (name) => name?.replace(/Sync$/, '');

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

// ─── Values ─────────────────────────────────────────────────────────────────

function unique(values) {
  const byKey = new Map();
  for (const value of values) byKey.set(`${value.whole}:${value.end}`, value);
  return [...byKey.values()];
}

/** "Nothing known" spelled as one unknown value. */
const oneOrMore = (values) => (values.length > 0 ? values : [UNKNOWN]);

/** `a + b`: when the start of `b` is unknown, nothing before it is at the end. */
const concatOne = (a, b) => (b.whole ? text(a.end + b.end, a.whole) : b);

const lastSegment = (end) => end.slice(Math.max(end.lastIndexOf('/'), end.lastIndexOf('\\')) + 1);

/** The path `join` gives when `value` is its last non-empty part. */
function joined(value) {
  const segment = lastSegment(value.end);
  if (segment === '..' || segment === '.' || (value.end === '' && !value.whole)) return UNKNOWN;
  return value.whole ? text(`/${value.end}`, false) : value;
}

function basename(value) {
  const segment = lastSegment(value.end);
  return segment === value.end ? value : text(segment);
}

const isEmptyText = (value) => value.whole && value.end === '';
const namesState = (value) => STATE_TARGET_RE.test(value.end);

const PATH_MODULES = new Set(['path', 'node:path']);

/** Judges the expressions of one file, within that file's work limit. */
class Judge {
  constructor(sourceFile) {
    this.bindings = new Bindings(sourceFile);
    this.work = 0;
    this.memos = { strings: new Map(), entries: new Map() };
    this.running = { strings: new Map(), entries: new Map() };
    this.depth = 0;
    // The outermost unfinished term the current computation ran into.
    this.cycleDepth = Infinity;
    // Results inside a cycle, kept only until the term that closes it is done.
    this.provisional = [];
    this.droppedValues = false;
    this.reaches = new Map();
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
    const sameFunction =
      functionAround(use) === home && binding.records.every((record) => functionAround(record.node) === home);
    const { found, certain } = sameFunction ? reach.search(use, home) : { found: binding.records, certain: false };
    return binding.initial && !certain ? [...found, binding.initial] : [...found];
  }

  // ── Strings ──

  strings(term) {
    return this.memoized('strings', term, () => this.kept(unique(this.computeStrings(term))));
  }

  /**
   * At most KEPT_VALUES of `values`, those naming STATE.md first. After a value
   * has been dropped, "not STATE.md" can no longer be said of this file.
   */
  kept(values) {
    if (values.length <= KEPT_VALUES) return values;
    this.droppedValues = true;
    const state = values.filter(namesState);
    return [...state, ...values.filter((value) => !namesState(value))].slice(0, KEPT_VALUES);
  }

  stringsOf(node) {
    return this.strings(this.bindings.expression(node));
  }

  concat(left, right) {
    const first = oneOrMore(left);
    const second = oneOrMore(right);
    this.spend(first.length * second.length);
    return this.kept(unique(first.flatMap((a) => second.map((b) => concatOne(a, b)))));
  }

  union(terms) {
    return terms.flatMap((term) => this.strings(term));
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
        return this.union(this.lookup(term.base, term.key));
      case 'element':
        return this.union(this.elements(term.base));
      default:
        return [];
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
    if (!member) return [];
    if (member.key === STATE_PATH_NAME) return [STATE_PATH];
    return this.union(this.lookup(this.bindings.expression(member.object), member.key));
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
    return this.union(records.map((record) => record.term));
  }

  binaryStrings(node) {
    const operator = node.operatorToken.kind;
    if (operator === ts.SyntaxKind.PlusToken || operator === ts.SyntaxKind.PlusEqualsToken) {
      return this.concat(this.stringsOf(node.left), this.stringsOf(node.right));
    }
    if (EITHER_SIDE.has(operator)) return this.unionOf(node.left, node.right);
    if (operator === ts.SyntaxKind.CommaToken || isAssignmentOperator(operator)) return this.stringsOf(node.right);
    return [];
  }

  callStrings(node) {
    const { expression: callee, arguments: args } = node;
    switch (this.pathFunction(callee)) {
      case 'join':
      case 'resolve':
        return this.joinStrings(args);
      case 'normalize':
        return args.length > 0 ? this.stringsOf(args[0]) : [];
      case 'basename':
        return args.length === 1 ? this.stringsOf(args[0]).map(basename) : [];
      case 'dirname':
        return [];
      default:
    }
    if (ts.isIdentifier(callee) && callee.text === 'String' && args.length === 1) return this.stringsOf(args[0]);
    const member = memberOf(callee);
    if (member && (member.key === 'toString' || member.key === 'trim')) return this.stringsOf(member.object);
    if (member && member.key === 'get' && args.length === 1) {
      return this.union(this.lookup(this.bindings.expression(member.object), literalKey(args[0])));
    }
    return this.union(this.returned(callee));
  }

  /** `join` for `path.join`, `path.posix.join`, and a bare `join` not declared here. */
  pathFunction(callee) {
    if (ts.isIdentifier(callee)) {
      const binding = this.bindings.resolve(callee);
      return this.localFunctions(binding).length > 0 ? null : (binding.importedAs ?? callee.text);
    }
    const member = memberOf(callee);
    if (!member) return null;
    let receiver = unwrap(member.object);
    const flavor = memberOf(receiver);
    if (flavor && (flavor.key === 'posix' || flavor.key === 'win32')) receiver = unwrap(flavor.object);
    return this.isPathModule(receiver) ? member.key : null;
  }

  /** `path`, `require('path')`, or a name imported or required from it. */
  isPathModule(node) {
    if (ts.isCallExpression(node)) return PATH_MODULES.has(literalKey(node.arguments[0]));
    if (!ts.isIdentifier(node)) return false;
    if (node.text === 'path') return true;
    const imported = node.getSourceFile().statements.some(
      (statement) =>
        ts.isImportDeclaration(statement) && PATH_MODULES.has(statement.moduleSpecifier.text) &&
        childrenOf(statement.importClause ?? statement.moduleSpecifier)
          .some((part) => (part.name ?? part).text === node.text),
    );
    return imported || this.bindings.resolve(node).records.some(
      ({ term }) => term.type === 'expression' && ts.isCallExpression(term.node) && this.isPathModule(term.node),
    );
  }

  joinStrings(args) {
    for (let i = args.length - 1; i >= 0; i--) {
      if (ts.isSpreadElement(args[i])) return [UNKNOWN];
      const values = oneOrMore(this.stringsOf(args[i]));
      if (!values.every(isEmptyText)) return values.map(joined);
    }
    return [];
  }

  /** The functions of this file that the binding can name. */
  localFunctions(binding) {
    const functions = binding.callable ? [binding.callable] : [];
    for (const { term } of binding.records) {
      if (term.type !== 'expression') continue;
      const value = unwrap(term.node);
      if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) functions.push(value);
    }
    return functions;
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
    for (const fn of this.localFunctions(this.bindings.resolve(callee))) {
      if (!fn.body) continue;
      if (ts.isBlock(fn.body)) fn.body.forEachChild(collect);
      else terms.push(this.bindings.expression(fn.body));
    }
    return terms;
  }

  // ── Containers ──

  /** `{ key, term, map }` for everything `term` holds; a null key is an unknown one. */
  entries(term) {
    return this.memoized('entries', term, () => {
      const entries = this.computeEntries(term);
      this.spend(entries.length);
      return entries;
    });
  }

  entriesOf(node) {
    return this.entries(this.bindings.expression(node));
  }

  /** The terms held under `key`; an unknown key on either side matches. */
  lookup(base, key) {
    return this.entries(base)
      .filter((entry) => key === null || entry.key === null || entry.key === key)
      .map((entry) => entry.term);
  }

  /** What iterating `base` yields. */
  elements(base) {
    return this.entries(base).map((entry) => (entry.map ? this.pair(entry) : entry.term));
  }

  pair(entry) {
    entry.pairTerm ??= { type: 'pair', key: entry.key, value: entry.term };
    return entry.pairTerm;
  }

  entriesOfAll(terms) {
    return terms.flatMap((term) => this.entries(term));
  }

  computeEntries(term) {
    switch (term.type) {
      case 'expression':
        return this.expressionEntries(term.node);
      case 'pair':
        return [
          { key: '0', term: term.key === null ? { type: 'unknown' } : { type: 'text', text: term.key } },
          { key: '1', term: term.value },
        ];
      case 'either':
        return this.entriesOfAll(term.terms);
      case 'member':
        return this.entriesOfAll(this.lookup(term.base, term.key));
      case 'element':
        return this.entriesOfAll(this.elements(term.base));
      default:
        return [];
    }
  }

  expressionEntries(node) {
    const inner = unwrap(node);
    if (inner !== node) return this.entriesOf(inner);
    if (ts.isObjectLiteralExpression(node)) return this.objectEntries(node);
    if (ts.isArrayLiteralExpression(node)) return this.arrayEntries(node);
    if (ts.isNewExpression(node)) return this.collectionEntries(node);
    if (ts.isIdentifier(node)) return this.identifierEntries(node);
    if (ts.isCallExpression(node)) return this.callEntries(node);
    if (ts.isConditionalExpression(node)) return [...this.entriesOf(node.whenTrue), ...this.entriesOf(node.whenFalse)];
    if (EITHER_SIDE.has(operatorOf(node))) return [...this.entriesOf(node.left), ...this.entriesOf(node.right)];
    const member = memberOf(node);
    return member ? this.entriesOfAll(this.lookup(this.bindings.expression(member.object), member.key)) : [];
  }

  objectEntries(node) {
    return node.properties.flatMap((property) => {
      if (ts.isSpreadAssignment(property)) return this.entriesOf(property.expression);
      if (ts.isShorthandPropertyAssignment(property)) {
        return [{ key: property.name.text, term: this.bindings.expression(property.name) }];
      }
      if (!ts.isPropertyAssignment(property)) return [];
      return [{ key: propertyKey(property.name), term: this.bindings.expression(property.initializer) }];
    });
  }

  arrayEntries(node) {
    return node.elements.flatMap((element, index) => {
      if (!ts.isSpreadElement(element)) return [{ key: String(index), term: this.bindings.expression(element) }];
      return this.entriesOf(element.expression).map((entry) => ({ ...entry, key: null }));
    });
  }

  /** `new Map(pairs)` and `new Set(values)`. */
  collectionEntries(node) {
    const kind = ts.isIdentifier(node.expression) ? node.expression.text : '';
    const [argument] = node.arguments ?? [];
    if (!argument || (kind !== 'Map' && kind !== 'Set')) return [];
    const items = this.elements(this.bindings.expression(argument));
    if (kind === 'Set') return items.map((term) => ({ key: null, term }));
    return items.flatMap((item) => {
      const parts = this.entries(item);
      const keys = parts.filter((part) => part.key === '0').flatMap((part) => this.strings(part.term));
      const key = keys.length === 1 && keys[0].whole ? keys[0].end : null;
      return parts.filter((part) => part.key === '1').map((part) => ({ key, term: part.term, map: true }));
    });
  }

  identifierEntries(node) {
    const binding = this.bindings.resolve(node);
    const assigned = this.reaching(binding, node).flatMap((record) => this.entries(record.term));
    return [...assigned, ...binding.puts];
  }

  callEntries(node) {
    const { expression: callee, arguments: args } = node;
    const member = memberOf(callee);
    if (member) {
      const receiver = unwrap(member.object);
      const isObject = ts.isIdentifier(receiver) && receiver.text === 'Object';
      const source = isObject ? args[0] : receiver;
      if (source && member.key === 'freeze') return this.entriesOf(source);
      if (source && member.key === 'values') return this.entriesOf(source).map(({ term }) => ({ key: null, term }));
      if (source && member.key === 'entries') {
        return this.entriesOf(source).map((entry) => ({ key: null, term: this.pair(entry) }));
      }
    }
    return this.entriesOfAll(this.returned(callee));
  }

  // ── Calls ──

  /** The `fs` method name a call goes by, through aliases, or null. */
  calledName(callee, seen = new Set()) {
    let target = unwrap(callee);
    if (operatorOf(target) === ts.SyntaxKind.CommaToken) target = unwrap(target.right);
    const member = memberOf(target);
    if (member) return member.key;
    if (!ts.isIdentifier(target)) return null;
    const binding = this.bindings.resolve(target);
    if (this.localFunctions(binding).length > 0) return null;
    const original = binding.importedAs ?? binding.destructuredFrom;
    if (original) return original;
    if (seen.has(binding)) return target.text;
    seen.add(binding);
    for (const { term } of binding.records) {
      if (term.type !== 'expression') continue;
      const name = this.calledName(term.node, seen);
      if (TARGET_ARGUMENT.has(fsName(name))) return name;
    }
    return target.text;
  }

  /** The expression a call writes to, or null when it writes no file. */
  writeTarget(call) {
    const name = fsName(this.calledName(call.expression));
    const index = TARGET_ARGUMENT.get(name);
    if (index === undefined) return null;
    const args = call.arguments;
    if (args.length <= index || args.slice(0, index + 1).some(ts.isSpreadElement)) return null;
    if (name === 'open' && this.opensForReading(args[1])) return null;
    return args[index];
  }

  opensForReading(flags) {
    if (!flags || ts.isFunctionLike(flags)) return true;
    if (ts.isNumericLiteral(flags)) return flags.text === '0';
    if ((memberOf(flags)?.key ?? flags.text) === 'O_RDONLY') return true;
    const values = this.stringsOf(flags);
    return values.length > 0 && values.every((value) => value.whole && /^rs?$/.test(value.end));
  }

  canBeState(node) {
    return this.stringsOf(node).some(namesState);
  }

  /** 'state', 'unresolved', or null when the call does not write STATE.md. */
  verdict(call) {
    try {
      this.spend(1);
      const target = this.writeTarget(call);
      if (!target) return null;
      if (this.canBeState(target)) return 'state';
      return this.droppedValues ? 'unresolved' : null;
    } catch (error) {
      if (!(error instanceof WorkLimitReached)) throw error;
      // Past the limit, only a call that goes by a write's name is reported as
      // unjudged. Finding the name is not counted work.
      return TARGET_ARGUMENT.has(fsName(this.calledName(call.expression))) ? 'unresolved' : null;
    }
  }
}

// ─── Entry points ───────────────────────────────────────────────────────────

const lineAt = (source, position) => source.slice(0, position).split('\n').length;

function findInTree(source, sourceFile) {
  const judge = new Judge(sourceFile);
  const found = [];
  walk(sourceFile, (node) => {
    if (!ts.isCallExpression(node)) return;
    const kind = judge.verdict(node);
    if (kind) found.push({ line: lineAt(source, node.getStart(sourceFile)), kind });
  });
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
    return sourceFile ? findInTree(source, sourceFile) : [{ line: lineAt(source, errorAt), kind: 'unparsed' }];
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
  return new Judge(sourceFile).canBeState(sourceFile.statements[0].expression);
}

module.exports = { findRawWrites, canBeStatePath };

'use strict';

/**
 * The names of one TypeScript source file and which of its assignments can
 * reach a use of a name. Read by `./write.cjs`.
 */

const ts = require('typescript');

const STATE_PATH_NAME = 'statePath';

// ─── Small syntax helpers ───────────────────────────────────────────────────

function childrenOf(node) {
  const children = [];
  node.forEachChild((child) => {
    children.push(child);
  });
  return children;
}

/** Every node of the tree, parents first, in source order. A loop, so depth costs no stack. */
function walk(root, visit) {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    visit(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
}

function unwrap(node) {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isNonNullExpression(inner) ||
    ts.isAwaitExpression(inner) || ts.isSatisfiesExpression(inner) || ts.isTypeAssertionExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

const operatorOf = (node) => (ts.isBinaryExpression(node) ? node.operatorToken.kind : undefined);
const isAssignmentOperator = (kind) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
const LOGICAL_ASSIGNMENTS = new Set([
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);
const EITHER_SIDE = new Set([
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

/** The key written as `'key'` or `0`, or null when it is computed. */
function literalKey(node) {
  if (!node) return null;
  return ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) ? node.text : null;
}

function propertyKey(name) {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  return literalKey(ts.isComputedPropertyName(name) ? name.expression : name);
}

/** `{ object, key }` for `object.key` and `object[key]`, else null. */
function memberOf(node) {
  if (ts.isPropertyAccessExpression(node)) return { object: node.expression, key: node.name.text };
  if (ts.isElementAccessExpression(node)) return { object: node.expression, key: literalKey(node.argumentExpression) };
  return null;
}

/** The module `require('x')` or `import('x')` loads, or null. */
function moduleOf(node) {
  const call = unwrap(node);
  if (!ts.isCallExpression(call)) return null;
  const { expression } = call;
  const loads =
    expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expression) && expression.text === 'require');
  return loads ? literalKey(call.arguments[0]) : null;
}

/** The module an import declaration or `import x = require()` takes names from. */
function importedModule(node) {
  if (ts.isImportEqualsDeclaration(node)) return literalKey(node.moduleReference.expression);
  let current = node;
  while (!ts.isImportDeclaration(current)) current = current.parent;
  return current.moduleSpecifier.text;
}

// ─── Scopes and assignments ─────────────────────────────────────────────────

function opensScope(node) {
  return (
    ts.isSourceFile(node) || ts.isFunctionLike(node) || ts.isBlock(node) || ts.isModuleBlock(node) ||
    ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) ||
    ts.isCatchClause(node) || ts.isCaseBlock(node)
  );
}

const isFunctionRoot = (node) => ts.isSourceFile(node) || ts.isFunctionLike(node);

function closest(node, wanted) {
  let current = node;
  while (!wanted(current)) current = current.parent;
  return current;
}

/** `closest`, remembered for every node passed, so that deep trees are climbed once. */
function remembered(wanted) {
  const answers = new WeakMap();
  return (node) => {
    const passed = [];
    let current = node;
    let found = answers.get(current);
    while (!found && !wanted(current)) {
      passed.push(current);
      current = current.parent;
      found = answers.get(current);
    }
    found ??= current;
    for (const below of passed) answers.set(below, found);
    return found;
  };
}

const functionAround = remembered(isFunctionRoot);

/**
 * The names of one file: where each is declared, what is assigned to it
 * (`records`) and what is put into it as a container (`puts`).
 */
class Bindings {
  constructor(sourceFile) {
    this.sourceFile = sourceFile;
    this.scopes = new Map();
    this.globals = new Map();
    this.expressions = new Map();
    walk(sourceFile, (node) => this.declare(node));
    // Built after `declare`, which is what makes a node a scope with names.
    this.scopeAround = remembered((node) => this.scopes.has(node) || !node.parent);
    walk(sourceFile, (node) => this.record(node));
  }

  /** The term for one expression; the same node always gives the same term. */
  expression(node) {
    let term = this.expressions.get(node);
    if (!term) this.expressions.set(node, (term = { type: 'expression', node }));
    return term;
  }

  newBinding(scope) {
    return { functionRoot: functionAround(scope), records: [], puts: [], initial: null, callable: null };
  }

  add(scope, name) {
    let names = this.scopes.get(scope);
    if (!names) this.scopes.set(scope, (names = new Map()));
    let binding = names.get(name);
    if (!binding) names.set(name, (binding = this.newBinding(scope)));
    return binding;
  }

  /** The binding `identifier` refers to; an undeclared name belongs to the file. */
  resolve(identifier) {
    const name = identifier.text;
    for (let node = identifier; node; node = node.parent && this.scopeAround(node.parent)) {
      const binding = this.scopes.get(node)?.get(name);
      if (binding) return binding;
    }
    let binding = this.globals.get(name);
    if (!binding) this.globals.set(name, (binding = this.newBinding(this.sourceFile)));
    return binding;
  }

  declare(node) {
    if (ts.isVariableDeclaration(node)) {
      const list = node.parent;
      const isVar = ts.isVariableDeclarationList(list) && !(list.flags & ts.NodeFlags.BlockScoped);
      const scope = ts.isCatchClause(list) ? list : closest(node.parent, isVar ? isFunctionRoot : opensScope);
      this.declarePattern(scope, node.name);
    } else if (ts.isParameter(node)) {
      this.declarePattern(node.parent, node.name);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      this.add(closest(node.parent, opensScope), node.name.text).callable = node;
    } else if (ts.isFunctionExpression(node) && node.name) {
      this.add(node, node.name.text).callable = node;
    } else if (ts.isClassDeclaration(node) && node.name) {
      this.add(closest(node.parent, opensScope), node.name.text);
    } else if (ts.isImportSpecifier(node)) {
      const binding = this.add(this.sourceFile, node.name.text);
      binding.importedAs = (node.propertyName ?? node.name).text;
      binding.module = importedModule(node);
    } else if ((ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) && node.name) {
      this.add(this.sourceFile, node.name.text).module = importedModule(node);
    }
  }

  declarePattern(scope, name) {
    if (ts.isIdentifier(name)) this.add(scope, name.text);
    else for (const element of name.elements) if (ts.isBindingElement(element)) this.declarePattern(scope, element.name);
  }

  record(node) {
    if (ts.isVariableDeclaration(node)) this.recordDeclaration(node);
    else if (ts.isParameter(node)) this.recordParameter(node);
    else if (isAssignmentOperator(operatorOf(node))) this.recordAssignment(node);
    else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) this.recordLoopTarget(node);
    else if (ts.isCallExpression(node)) this.recordPut(node);
  }

  /** What each pass of `for … of/in` hands to its variable. */
  loopTerm(loop) {
    if (ts.isForInStatement(loop)) return { type: 'unknown' };
    return { type: 'element', base: this.expression(loop.expression) };
  }

  recordDeclaration(node) {
    const list = node.parent;
    const loop = list.parent;
    if (ts.isCatchClause(list)) {
      this.assign(node.name, { type: 'unknown' }, node);
    } else if (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) {
      this.assign(node.name, this.loopTerm(loop), node);
    } else if (node.initializer) {
      this.assign(node.name, this.expression(node.initializer), node);
      this.recordModule(node.name, moduleOf(node.initializer));
    }
  }

  recordModule(name, module) {
    if (!module) return;
    if (ts.isIdentifier(name)) this.resolve(name).module = module;
    else for (const element of name.elements) if (ts.isBindingElement(element)) this.recordModule(element.name, module);
  }

  recordParameter(node) {
    // A default is used only when the caller passes nothing.
    const term = node.initializer
      ? { type: 'either', terms: [{ type: 'unknown' }, this.expression(node.initializer)] }
      : { type: 'unknown' };
    for (const [identifier, value] of this.targets(node.name, term)) {
      this.resolve(identifier).initial = { node, term: value };
    }
  }

  recordLoopTarget(loop) {
    const target = loop.initializer;
    if (!ts.isVariableDeclarationList(target)) this.assign(target, this.loopTerm(loop), target);
  }

  recordAssignment(node) {
    const { left, right } = node;
    const member = memberOf(left);
    if (member) {
      this.put(member.object, member.key, this.expression(right));
      return;
    }
    this.assign(left, this.assignedTerm(node), node);
  }

  assignedTerm({ left, right, operatorToken }) {
    const operator = operatorToken.kind;
    if (operator === ts.SyntaxKind.PlusEqualsToken) {
      return { type: 'concat', left: this.expression(left), right: this.expression(right) };
    }
    if (operator === ts.SyntaxKind.EqualsToken || LOGICAL_ASSIGNMENTS.has(operator)) return this.expression(right);
    return { type: 'unknown' };
  }

  assign(target, term, node) {
    for (const [identifier, value] of this.targets(target, term)) {
      this.resolve(identifier).records.push({ node, term: value });
    }
  }

  /** `[identifier, term]` for every name a plain or destructuring target binds. */
  *targets(target, term) {
    if (ts.isIdentifier(target)) {
      yield [target, term];
    } else if (ts.isObjectBindingPattern(target) || ts.isArrayBindingPattern(target)) {
      yield* this.bindingPatternTargets(target, term);
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const property of target.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          yield [property.name, this.part(term, property.name.text, property.objectAssignmentInitializer)];
        } else if (ts.isPropertyAssignment(property)) {
          yield* this.defaultedTargets(property.initializer, term, propertyKey(property.name));
        }
      }
    } else if (ts.isArrayLiteralExpression(target)) {
      for (const [index, element] of target.elements.entries()) {
        yield* this.defaultedTargets(element, term, String(index));
      }
    }
  }

  *bindingPatternTargets(pattern, term) {
    const byName = ts.isObjectBindingPattern(pattern);
    for (const [index, element] of pattern.elements.entries()) {
      if (!ts.isBindingElement(element)) continue;
      const key = byName ? propertyKey(element.propertyName ?? element.name) : String(index);
      // What a rest element holds has keys of its own, which are not followed.
      const value = element.dotDotDotToken ? { type: 'rest', base: term } : this.part(term, key, element.initializer);
      if (byName && ts.isIdentifier(element.name)) this.resolve(element.name).destructuredFrom = key;
      yield* this.targets(element.name, value);
    }
  }

  *defaultedTargets(target, term, key) {
    if (operatorOf(target) === ts.SyntaxKind.EqualsToken) {
      yield* this.targets(target.left, this.part(term, key, target.right));
    } else {
      yield* this.targets(target, this.part(term, key));
    }
  }

  /** What destructuring takes from `term` under `key`, with its default. */
  part(term, key, fallback) {
    const found = key === STATE_PATH_NAME ? { type: 'state' } : { type: 'member', base: term, key };
    return fallback ? { type: 'either', terms: [found, this.expression(fallback)] } : found;
  }

  put(object, key, term, isMapEntry = false) {
    const target = unwrap(object);
    if (ts.isIdentifier(target)) this.resolve(target).puts.push({ key, term, map: isMapEntry });
  }

  /** `map.set(k, v)`, `set.add(v)`, `list.push(v)`. */
  recordPut(call) {
    const member = memberOf(call.expression);
    if (!member) return;
    const values = call.arguments;
    if (member.key === 'set' && values.length === 2) {
      this.put(member.object, literalKey(values[0]), this.expression(values[1]), true);
    } else if (member.key === 'add' || member.key === 'push' || member.key === 'unshift') {
      for (const value of values) this.put(member.object, null, this.expression(value));
    }
  }
}

// ─── Which assignments reach a use ──────────────────────────────────────────

const within = (inner, outer) => inner.pos >= outer.pos && inner.end <= outer.end;
const NOTHING = { found: [], certain: false };

/** Some part of `node` may not run: `?.`, or a default in a destructuring or parameter. */
function maySkipPart(node) {
  if (ts.isOptionalChain(node) || ts.isBindingElement(node) || ts.isParameter(node)) return true;
  if (ts.isShorthandPropertyAssignment(node)) return Boolean(node.objectAssignmentInitializer);
  return (
    operatorOf(node) === ts.SyntaxKind.EqualsToken &&
    (ts.isArrayLiteralExpression(node.parent) || ts.isPropertyAssignment(node.parent))
  );
}

/**
 * The backward search for one binding from one use. A certain assignment ends
 * it; one that may be skipped only adds its value.
 */
class Reach {
  constructor(records, spend) {
    this.records = records;
    this.spend = spend;
    this.at = new Map();
    this.holders = new Set();
    // Parent -> its children that hold an assignment, in source order.
    this.held = new Map();
    for (const record of records) {
      if (!this.at.has(record.node)) this.at.set(record.node, []);
      this.at.get(record.node).push(record);
      for (let node = record.node; node && !this.holders.has(node); node = node.parent) this.holders.add(node);
    }
    for (const node of this.holders) {
      if (!this.held.has(node.parent)) this.held.set(node.parent, []);
      this.held.get(node.parent).push(node);
    }
    for (const nodes of this.held.values()) nodes.sort((a, b) => a.pos - b.pos);
  }

  holdersIn(node) {
    return this.held.get(node) ?? [];
  }

  /** How many of `nodes` stand before `child` in the source. */
  countBefore(nodes, child) {
    let low = 0;
    let high = nodes.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (nodes[middle].pos < child.pos) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  allWithin(node) {
    this.spend(this.records.length);
    return this.records.filter((record) => within(record.node, node));
  }

  /** The assignments that can be the last one `node` makes, and whether it surely makes one. */
  last(node) {
    this.spend(1);
    const own = this.at.get(node);
    if (own) return { found: own, certain: !LOGICAL_ASSIGNMENTS.has(operatorOf(node)) };
    if (!this.holders.has(node) || ts.isFunctionLike(node)) return NOTHING;
    // A static block or computed member name runs, but not for certain in this order.
    if (ts.isClassLike(node)) return { found: this.allWithin(node), certain: false };
    if (maySkipPart(node)) return { found: this.inOrder(this.holdersIn(node)).found, certain: false };
    if (ts.isIfStatement(node)) return this.branches(node.expression, node.thenStatement, node.elseStatement);
    if (ts.isConditionalExpression(node)) return this.branches(node.condition, node.whenTrue, node.whenFalse);
    if (EITHER_SIDE.has(operatorOf(node)) || LOGICAL_ASSIGNMENTS.has(operatorOf(node))) {
      const left = this.last(node.left);
      return { found: [...this.last(node.right).found, ...left.found], certain: left.certain };
    }
    if (ts.isTryStatement(node) && node.finallyBlock) {
      const always = this.last(node.finallyBlock);
      if (always.certain) return always;
    }
    // Which of these assignments runs last, if any, is not in the text order.
    const unordered =
      ts.isIterationStatement(node, false) || ts.isSwitchStatement(node) || ts.isTryStatement(node) ||
      ts.isLabeledStatement(node);
    return unordered ? { found: this.allWithin(node), certain: false } : this.inOrder(this.holdersIn(node));
  }

  /** The assignments of the first `end` of `nodes`, the last one first. */
  inOrder(nodes, end = nodes.length) {
    const found = [];
    for (let i = end - 1; i >= 0; i--) {
      const step = this.last(nodes[i]);
      for (const record of step.found) found.push(record);
      if (step.certain) return { found, certain: true };
    }
    return { found, certain: false };
  }

  branches(condition, first, second) {
    const one = this.last(first);
    const other = second ? this.last(second) : NOTHING;
    const found = [...one.found, ...other.found];
    if (one.certain && other.certain) return { found, certain: true };
    const before = this.last(condition);
    return { found: [...found, ...before.found], certain: before.certain };
  }

  /** `[nodes, end]`: the parts of `parent` that have run when control enters `child`. */
  ranBefore(parent, child) {
    const all = (nodes) => [nodes, nodes.length];
    if (ts.isIfStatement(parent)) return all(child === parent.expression ? [] : [parent.expression]);
    if (ts.isConditionalExpression(parent)) return all(child === parent.condition ? [] : [parent.condition]);
    if (ts.isTryStatement(parent) || ts.isCaseBlock(parent)) return all([]);
    // The incrementor is earlier in the text than the body but has not run on the first pass.
    if (ts.isForStatement(parent) && child === parent.statement) {
      return all([parent.initializer, parent.condition].filter(Boolean));
    }
    const held = this.holdersIn(parent);
    return [held, this.countBefore(held, child)];
  }

  /** Assignments that may have run before `child` without having to. */
  alsoBefore(parent, child) {
    if (ts.isIterationStatement(parent, false) || ts.isCaseBlock(parent)) return this.allWithin(parent);
    if (ts.isTryStatement(parent) && child !== parent.tryBlock) {
      const earlier = this.allWithin(parent.tryBlock);
      if (child === parent.finallyBlock && parent.catchClause) earlier.push(...this.allWithin(parent.catchClause));
      return earlier;
    }
    return [];
  }

  /** `{ found, certain }` for a use in the function that declares the binding. */
  search(use, functionRoot) {
    const found = new Set();
    for (let child = use; child !== functionRoot; child = child.parent) {
      const parent = child.parent;
      this.spend(1);
      const step = this.inOrder(...this.ranBefore(parent, child));
      for (const record of step.found) found.add(record);
      // Before the search may end: a loop runs its body again after its head.
      for (const record of this.alsoBefore(parent, child)) found.add(record);
      if (step.certain) return { found, certain: true };
    }
    return { found, certain: false };
  }
}

module.exports = {
  STATE_PATH_NAME,
  Bindings,
  Reach,
  childrenOf,
  walk,
  unwrap,
  operatorOf,
  isAssignmentOperator,
  EITHER_SIDE,
  moduleOf,
  literalKey,
  propertyKey,
  memberOf,
  functionAround,
};

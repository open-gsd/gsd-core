'use strict';

/**
 * What a name or a callee can be: the one answer for `fs` writes and reads,
 * `path` helpers, `require` and the functions of the file. Read by `./write.cjs`.
 *
 * An expression can be any of a set of refs: `path`, `fs`, `require`, `project`
 * (a module of the project), `other` (a value known to be neither module nor
 * function), `unknown` (a value that is not followed), the functions `path.X`,
 * `fs.X` and `?.X`, the last known by its name only, `own.X`, the name an unknown
 * value was given, and `fn:n` and `object:n`, a function or an object literal
 * written in this file.
 *
 * A set says what is known. A name not solved yet has nothing and gives nothing,
 * through a member too. A name that has nothing once solved, or has `unknown`,
 * goes by its name.
 */

const ts = require('typescript');
const { unwrap, operatorOf, isAssignmentOperator, memberOf, moduleOf, literalKey, propertyKey, EITHER_SIDE } = require('./bindings.cjs');

// Method name (without `Sync`) -> index of the argument that is written to.
const TARGET_ARGUMENT = new Map([
  ['writeFile', 0], ['appendFile', 0], ['truncate', 0], ['createWriteStream', 0], ['open', 0],
  ['rename', 1], ['copyFile', 1], ['cp', 1], ['link', 1], ['symlink', 1],
]);
const PATH_MODULES = new Set(['path', 'path/posix', 'path/win32', 'node:path', 'node:path/posix', 'node:path/win32']);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'fs-extra', 'graceful-fs']);
// The members of a module that are that module again.
const SAME_MODULE = { path: new Set(['posix', 'win32', 'default']), fs: new Set(['promises', 'default']) };
// What the TypeScript compiler wraps an imported module in.
const IMPORT_HELPERS = new Set(['__importStar', '__importDefault']);

const fsName = (name) => name?.replace(/Sync$/, '');
const isFunctionValue = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);
const functionName = (ref) => ref.slice(ref.indexOf('.') + 1);
const isLiteral = (node) =>
  ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isTemplateExpression(node) ||
  ts.isArrayLiteralExpression(node) || ts.isRegularExpressionLiteral(node);

function moduleRefs(module) {
  if (PATH_MODULES.has(module)) return ['path'];
  if (FS_MODULES.has(module)) return ['fs'];
  // A relative import is a module of the project, so its functions are not `fs` calls.
  return [/^\.\.?(?:\/|$)/.test(module) ? 'project' : 'unknown'];
}

/** `object.key`, for one thing other than an object literal that the object can be. */
function memberOfRef(ref, key) {
  if (key === null) return ['unknown'];
  // Whatever holds it, a member called `path` or `fs` is taken for the module.
  const module = key === 'path' || key === 'fs' ? [key] : [];
  if (ref === 'path' || ref === 'fs') return [SAME_MODULE[ref].has(key) ? ref : `${ref}.${key}`, ...module];
  if (ref === 'project') return module.length > 0 ? module : ['project'];
  return ['unknown', `?.${key}`, ...module];
}

/** What the name itself says, where its values do not tell: a module, or a function of that name. */
const byName = (name) => (name === 'path' || name === 'fs' || name === 'require' ? [name] : ['unknown', `?.${name}`]);

/** Whether a name, or a member by this key, must also go by the name. */
const goesByName = (refs, name) => refs.has('unknown') || ((name === 'path' || name === 'fs') && refs.has('project'));

/**
 * One question about one expression: the bindings and object members it leads
 * to, solved to a fixed point.
 */
class Solver {
  constructor(callees) {
    this.callees = callees;
    this.open = new Map(); // binding or property -> { name, values, refs, users }
    this.pending = new Set();
    this.current = null;
  }

  solve(node) {
    for (;;) {
      this.settle();
      const found = this.node(node);
      if (this.pending.size > 0 || this.nameTheEmpty()) continue;
      for (const [cell, { refs }] of this.open) this.callees.settled.set(cell, refs);
      return found;
    }
  }

  settle() {
    // A set keeps the order of insertion, so a cell added again is visited again.
    for (const cell of this.pending) {
      this.pending.delete(cell);
      this.current = cell;
      const entry = this.open.get(cell);
      this.add(entry, entry.values());
    }
    this.current = null;
  }

  add({ refs, users }, found) {
    const before = refs.size;
    for (const ref of found) refs.add(ref);
    if (refs.size > before) for (const user of users) this.pending.add(user);
  }

  /** What turned out to have no value at all goes by its name; whether any did. */
  nameTheEmpty() {
    const empty = [...this.open.values()].filter(({ refs }) => refs.size === 0);
    for (const entry of empty) this.add(entry, byName(entry.name));
    return empty.length > 0;
  }

  /** The refs so far of one binding or property; `values` finds more of them. */
  read(cell, name, values) {
    let refs = this.callees.settled.get(cell);
    if (!refs) {
      let entry = this.open.get(cell);
      if (!entry) {
        this.open.set(cell, (entry = { name, values, refs: new Set(), users: new Set() }));
        this.pending.add(cell);
      }
      if (this.current) entry.users.add(this.current);
      refs = entry.refs;
    }
    return refs;
  }

  lookup(identifier) {
    const binding = this.callees.bindings.resolve(identifier);
    return this.read(binding, identifier.text, () => this.valuesOf(binding, identifier.text));
  }

  /** Every ref of every set, once, counted as work. */
  union(...sets) {
    const found = new Set();
    for (const set of sets) {
      this.callees.spend(1 + set.size);
      for (const ref of set) found.add(ref);
    }
    return found;
  }

  valuesOf(binding, name) {
    const terms = binding.records.map((record) => record.term);
    if (binding.initial) terms.push(binding.initial.term);
    const found = this.union(...terms.map((term) => this.term(term)));
    if (binding.callable) found.add(this.callees.written('fn', binding.callable));
    // Only an import declaration gives a name a module and no assignment.
    const imported = terms.length === 0 && binding.module;
    if (imported) {
      const module = new Set(moduleRefs(binding.module));
      for (const ref of binding.importedAs ? this.member(module, binding.importedAs) : module) found.add(ref);
    }
    const unassigned = terms.length === 0 && !imported && !binding.callable;
    if (unassigned) for (const ref of byName(name)) found.add(ref);
    // A name that was given a value only labels it, so it is no evidence against clearing.
    else if (goesByName(found, name)) for (const ref of byName(name)) found.add(ref.replace('?.', 'own.'));
    return found;
  }

  /** `object.key`, for an object that can be any of `refs`. */
  member(refs, key) {
    const found = new Set();
    for (const ref of refs) {
      this.callees.spend(1);
      const object = this.callees.literals.get(ref);
      if (object) for (const value of this.property(object, key)) found.add(value);
      else for (const value of memberOfRef(ref, key)) found.add(value);
    }
    return found;
  }

  /** A member of an object literal: the values written in it, else unknown. */
  property(object, key) {
    const found = new Set();
    let written = false;
    let other = key === null;
    for (const property of object.properties) {
      this.callees.spend(1);
      const name = property.name && propertyKey(property.name);
      if (name === undefined || name === null) other = true;
      else if (name === key) {
        written = true;
        for (const ref of this.valueOfProperty(property, key)) found.add(ref);
      }
    }
    if (!written || other) for (const ref of memberOfRef('unknown', key)) found.add(ref);
    return found;
  }

  valueOfProperty(property, key) {
    if (ts.isShorthandPropertyAssignment(property)) return this.lookup(property.name);
    if (ts.isMethodDeclaration(property)) return [this.callees.written('fn', property)];
    // A getter or setter is no value, so it is a member nobody knows.
    if (!ts.isPropertyAssignment(property)) return memberOfRef('unknown', key);
    return this.read(property, key, () => {
      const found = this.union(this.node(property.initializer));
      if (goesByName(found, key)) for (const ref of byName(key)) found.add(ref);
      return found;
    });
  }

  term(term) {
    switch (term.type) {
      case 'expression':
        return this.node(term.node);
      case 'member':
        return this.member(this.term(term.base), term.key);
      case 'either':
        return this.union(...term.terms.map((inner) => this.term(inner)));
      case 'state':
      case 'concat':
        return new Set(['other']);
      default:
        return new Set(['unknown']);
    }
  }

  node(expression) {
    this.callees.spend(1);
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) return this.lookup(node);
    const member = memberOf(node);
    if (member) return this.member(this.node(member.object), this.callees.memberName(node));
    if (ts.isCallExpression(node)) return this.call(node);
    if (ts.isConditionalExpression(node)) return this.union(this.node(node.whenTrue), this.node(node.whenFalse));
    const operator = operatorOf(node);
    if (EITHER_SIDE.has(operator)) return this.either(node);
    if (operator === ts.SyntaxKind.CommaToken || isAssignmentOperator(operator)) return this.node(node.right);
    if (isFunctionValue(node)) return new Set([this.callees.written('fn', node)]);
    if (ts.isObjectLiteralExpression(node)) return new Set([this.callees.written('object', node)]);
    return new Set([operator !== undefined || isLiteral(node) ? 'other' : 'unknown']);
  }

  /** `a || b ?? c …`, as one union: a chain is as deep as it is long. */
  either(node) {
    const operands = [];
    let left = node;
    for (; EITHER_SIDE.has(operatorOf(left)); left = left.left) operands.push(left.right);
    return this.union(...[left, ...operands].map((operand) => this.node(operand)));
  }

  /** `require('x')`, under any alias of `require`, and the import helpers. */
  call(node) {
    const { expression: callee, arguments: args } = node;
    const direct = moduleOf(node);
    if (direct !== null) return new Set(moduleRefs(direct));
    // Only a plain name is asked, so a chain of calls is not walked to its root.
    if (!ts.isIdentifier(callee)) return new Set(['unknown']);
    if (IMPORT_HELPERS.has(callee.text) && args.length > 0) return this.node(args[0]);
    const refs = this.lookup(callee);
    const module = refs.has('require') ? literalKey(args[0]) : null;
    const found = new Set(module === null ? [] : moduleRefs(module));
    if ([...refs].some((ref) => ref !== 'require' || module === null)) found.add('unknown');
    return found;
  }
}

class Callees {
  /**
   * @param bindings the names of the file
   * @param spend counts one unit of work
   * @param knownText the one string a computed member name can be, or null
   */
  constructor(bindings, spend, knownText) {
    this.bindings = bindings;
    this.spend = spend;
    this.knownText = knownText;
    this.settled = new Map();
    this.refs = new Map();
    this.refOfWritten = new Map();
    this.functions = new Map(); // `fn:n` -> the function
    this.literals = new Map(); // `object:n` -> the object literal
  }

  /** The ref of a function or an object literal of this file. */
  written(kind, node) {
    let ref = this.refOfWritten.get(node);
    if (!ref) {
      this.refOfWritten.set(node, (ref = `${kind}:${this.refOfWritten.size}`));
      (kind === 'fn' ? this.functions : this.literals).set(ref, node);
    }
    return ref;
  }

  /** The functions of this file the callee can be, and whether it can be nothing else. */
  functionsOf(callee) {
    const refs = this.refsOf(callee);
    const functions = refs.filter((ref) => this.functions.has(ref)).map((ref) => this.functions.get(ref));
    return { functions, only: functions.length === refs.length };
  }

  /** What the expression can be. */
  refsOf(node) {
    let found = this.refs.get(node);
    if (!found) this.refs.set(node, (found = [...new Solver(this).solve(node)]));
    // Every caller walks the whole answer, so asking again is work too.
    this.spend(found.length);
    return found;
  }

  memberName(node) {
    const member = memberOf(node);
    return member.key ?? this.knownText(node.argumentExpression);
  }

  /** The function names a call can go by. A member call goes by its method name. */
  calledNames(callee) {
    let target = unwrap(callee);
    if (operatorOf(target) === ts.SyntaxKind.CommaToken) target = unwrap(target.right);
    if (memberOf(target)) return [this.memberName(target)];
    return [...new Set(this.refsOf(target).filter((ref) => ref.includes('.')).map(functionName))];
  }

  /** The `path` functions the callee can be; a plain name may be one by its name. */
  pathHelpers(callee) {
    const plain = ts.isIdentifier(unwrap(callee));
    const helpers = this.refsOf(callee).filter((ref) => ref.startsWith('path.') || (plain && /^(?:\?|own)\./.test(ref)));
    return [...new Set(helpers.map(functionName))];
  }

  /**
   * Whether the callee is a function of `module` among `names`: some value of it
   * is, and none is known to be, or to be named, something else. What clears a
   * target.
   */
  isCertainly(callee, module, names) {
    const refs = this.refsOf(callee);
    const named = (ref) => names.has(fsName(functionName(ref)));
    const wanted = (ref) => ref.startsWith(`${module}.`) && named(ref);
    const harmless = (ref) => ref === 'unknown' || ref.startsWith('own.') || (ref.startsWith('?.') && named(ref));
    return refs.some(wanted) && refs.every((ref) => wanted(ref) || harmless(ref));
  }
}

module.exports = { Callees, TARGET_ARGUMENT, fsName };

'use strict';

/**
 * What a name or a callee can be: the one answer for `fs` writes and reads,
 * `path` helpers, `require` and the functions of the file. Read by `./write.cjs`.
 *
 * An expression can be any of a set of refs: `path`, `fs`, `require`, `local` (a
 * function of this file), `project` (a module of the project), `other` (a value
 * known to be none of these), `unknown`, and the functions `path.X`, `fs.X` and
 * `?.X`, the last known by its name only. A name counts by itself when some
 * value of it is unknown or there is none.
 */

const ts = require('typescript');
const { unwrap, operatorOf, isAssignmentOperator, memberOf, moduleOf, literalKey, EITHER_SIDE } = require('./bindings.cjs');

// Method name (without `Sync`) -> index of the argument that is written to.
const TARGET_ARGUMENT = new Map([
  ['writeFile', 0], ['appendFile', 0], ['truncate', 0], ['createWriteStream', 0], ['open', 0],
  ['rename', 1], ['copyFile', 1], ['cp', 1], ['link', 1], ['symlink', 1],
]);
const PATH_MODULES = new Set(['path', 'node:path']);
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
  ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node) || ts.isRegularExpressionLiteral(node);

function moduleRefs(module) {
  if (PATH_MODULES.has(module)) return ['path'];
  if (FS_MODULES.has(module)) return ['fs'];
  // A relative import is a module of the project, so its functions are not `fs` calls.
  return [/^\.\.?(?:\/|$)/.test(module) ? 'project' : 'unknown'];
}

/** `object.key`, for an object that can be any of `refs`. */
function memberRefs(refs, key) {
  if (key === null) return ['unknown'];
  // Whatever holds it, a member called `path` or `fs` is taken for the module.
  const found = key === 'path' || key === 'fs' ? [key] : [];
  for (const ref of refs.length > 0 ? refs : ['unknown']) {
    if (ref === 'path' || ref === 'fs') found.push(SAME_MODULE[ref].has(key) ? ref : `${ref}.${key}`);
    else if (ref === 'project') found.push(...(found.includes(key) ? [] : ['project']));
    else found.push('unknown', `?.${key}`, ...(ref === 'other' ? ['other'] : []));
  }
  return found;
}

/** What the name itself says, where its values do not tell: a module, or a function of that name. */
const byName = (name) => (name === 'path' || name === 'fs' || name === 'require' ? [name] : ['unknown', `?.${name}`]);

/** One question about one expression: the bindings it leads to, to a fixed point. */
class Solver {
  constructor(callees) {
    this.callees = callees;
    this.open = new Map(); // binding -> { name, refs, users }
    this.pending = new Set();
    this.current = null;
  }

  solve(node) {
    const found = this.node(node);
    if (this.pending.size === 0) return found;
    this.settle();
    for (const [binding, { refs }] of this.open) this.callees.settled.set(binding, refs);
    return this.node(node);
  }

  settle() {
    // A set keeps the order of insertion, so a binding added again is visited again.
    for (const binding of this.pending) {
      this.pending.delete(binding);
      this.current = binding;
      const { name, refs, users } = this.open.get(binding);
      const before = refs.size;
      for (const ref of this.valuesOf(binding, name)) refs.add(ref);
      if (refs.size > before) for (const user of users) this.pending.add(user);
    }
    this.current = null;
  }

  valuesOf(binding, name) {
    const terms = binding.records.map((record) => record.term);
    if (binding.initial) terms.push(binding.initial.term);
    const found = new Set(binding.callable ? ['local'] : []);
    // Only an import declaration gives a name a module and no assignment.
    const imported = terms.length === 0 && binding.module;
    if (imported) {
      const module = moduleRefs(binding.module);
      for (const ref of binding.importedAs ? memberRefs(module, binding.importedAs) : module) found.add(ref);
    }
    for (const term of terms) for (const ref of this.term(term)) found.add(ref);
    this.callees.spend(1 + terms.length + found.size);
    const unassigned = terms.length === 0 && !imported && !binding.callable;
    const isModule = name === 'path' || name === 'fs';
    if (unassigned || found.has('unknown') || (isModule && found.has('project'))) {
      for (const ref of byName(name)) found.add(ref);
    }
    return found;
  }

  lookup(identifier) {
    const binding = this.callees.bindings.resolve(identifier);
    let refs = this.callees.settled.get(binding);
    if (!refs) {
      let entry = this.open.get(binding);
      if (!entry) {
        this.open.set(binding, (entry = { name: identifier.text, refs: new Set(), users: new Set() }));
        this.pending.add(binding);
      }
      if (this.current) entry.users.add(this.current);
      refs = entry.refs;
    }
    this.callees.spend(refs.size);
    return [...refs];
  }

  term(term) {
    switch (term.type) {
      case 'expression':
        return this.node(term.node);
      case 'member':
        return memberRefs(this.term(term.base), term.key);
      case 'either':
        return term.terms.flatMap((inner) => this.term(inner));
      case 'state':
      case 'concat':
        return ['other'];
      default:
        return ['unknown'];
    }
  }

  node(expression) {
    this.callees.spend(1);
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) return this.lookup(node);
    const member = memberOf(node);
    if (member) return memberRefs(this.node(member.object), this.callees.memberName(node));
    if (ts.isCallExpression(node)) return this.call(node);
    if (ts.isConditionalExpression(node)) return [...this.node(node.whenTrue), ...this.node(node.whenFalse)];
    const operator = operatorOf(node);
    if (EITHER_SIDE.has(operator)) return [...this.node(node.left), ...this.node(node.right)];
    if (operator === ts.SyntaxKind.CommaToken || isAssignmentOperator(operator)) return this.node(node.right);
    if (isFunctionValue(node) || ts.isClassExpression(node)) return ['local'];
    return [operator !== undefined || isLiteral(node) ? 'other' : 'unknown'];
  }

  /** `require('x')`, under any alias of `require`, and the import helpers. */
  call(node) {
    const { expression: callee, arguments: args } = node;
    // Only a plain name is asked, so a chain of calls is not walked to its root.
    const name = ts.isIdentifier(callee) ? callee : null;
    const module = moduleOf(node) ?? (name && this.node(name).includes('require') ? literalKey(args[0]) : null);
    if (module !== null) return moduleRefs(module);
    return IMPORT_HELPERS.has(name?.text) && args.length > 0 ? this.node(args[0]) : ['unknown'];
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
    this.functions = new Map();
    this.settled = new Map();
    this.refs = new Map();
  }

  /** The functions of this file that the binding can name. */
  localFunctions(binding) {
    let functions = this.functions.get(binding);
    if (functions) return functions;
    this.spend(binding.records.length);
    functions = binding.callable ? [binding.callable] : [];
    for (const { term } of binding.records) {
      if (term.type === 'expression' && isFunctionValue(unwrap(term.node))) functions.push(unwrap(term.node));
    }
    this.functions.set(binding, functions);
    return functions;
  }

  /** What the expression can be. */
  refsOf(node) {
    let found = this.refs.get(node);
    if (!found) this.refs.set(node, (found = [...new Set(new Solver(this).solve(node))]));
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
    const helpers = this.refsOf(callee).filter((ref) => ref.startsWith('path.') || (plain && ref.startsWith('?.')));
    return [...new Set(helpers.map(functionName))];
  }

  /**
   * Whether the callee is a function of `module` among `names`: some value of it
   * is, and none is known to be something else. What clears a target.
   */
  isCertainly(callee, module, names) {
    const refs = this.refsOf(callee);
    const wanted = (ref) => ref.startsWith(`${module}.`) && (!names || names.has(fsName(functionName(ref))));
    return refs.some(wanted) && refs.every((ref) => wanted(ref) || ref === 'unknown' || ref.startsWith('?.'));
  }
}

module.exports = { Callees, TARGET_ARGUMENT, fsName };

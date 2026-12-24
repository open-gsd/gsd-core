'use strict';

/**
 * Which function a call goes by: an `fs` write, a `path` helper or a function of
 * the file, through imports and aliases. Read by `./write.cjs`.
 */

const ts = require('typescript');
const { unwrap, operatorOf, memberOf, moduleOf, EITHER_SIDE } = require('./bindings.cjs');

// Method name (without `Sync`) -> index of the argument that is written to.
const TARGET_ARGUMENT = new Map([
  ['writeFile', 0], ['appendFile', 0], ['truncate', 0], ['createWriteStream', 0], ['open', 0],
  ['rename', 1], ['copyFile', 1], ['cp', 1], ['link', 1], ['symlink', 1],
]);
// A relative import is a module of the project, so its functions are not `fs` calls.
const isProjectModule = (module) => /^\.\.?(?:\/|$)/.test(module ?? '');
const PATH_MODULES = new Set(['path', 'node:path']);
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'fs-extra', 'graceful-fs']);
// `fs` calls that give back content or other names, not the path they were given.
const FS_READS = new Set(['read', 'readFile', 'readdir', 'readlink']);
/** What `pathRef` gives for the `path` module itself. */
const PATH_MODULE = Symbol('path module');

const fsName = (name) => name?.replace(/Sync$/, '');
const isWriteName = (name) => TARGET_ARGUMENT.has(fsName(name));
const isFunctionValue = (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/** The expressions a term can stand for, and the keys destructuring took. */
function* sourcesOf(term) {
  if (term.type === 'expression') yield { node: term.node };
  else if (term.type === 'member') yield { key: term.key };
  else if (term.type === 'either') for (const inner of term.terms) yield* sourcesOf(inner);
}

/** The expressions `node` can evaluate to without computing anything. */
function branchesOf(node) {
  const inner = unwrap(node);
  if (ts.isConditionalExpression(inner)) return [inner.whenTrue, inner.whenFalse];
  if (EITHER_SIDE.has(operatorOf(inner))) return [inner.left, inner.right];
  if (operatorOf(inner) === ts.SyntaxKind.CommaToken) return [inner.right];
  return [inner];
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
    this.fsNames = new Map();
    this.pathRefs = new Map();
    this.fsRefs = new Map();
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

  /** Whether the binding can also hold something that is no function of this file. */
  canBeOther(binding) {
    this.spend(binding.records.length);
    const isLocal = ({ term }) => term.type === 'expression' && isFunctionValue(unwrap(term.node));
    return Boolean(binding.initial) || !binding.records.every(isLocal);
  }

  // ── fs ──

  /** A read of `fs`, whose result is content or other names, not the path it was given. */
  isFsRead(callee) {
    if (!FS_READS.has(fsName(this.calledName(callee)))) return false;
    const member = memberOf(unwrap(callee));
    return this.isFs(member ? member.object : callee);
  }

  /** `fs`, `deps.fs`, `fs.promises`, or a name that holds one of them or came from one. */
  isFs(expression) {
    const node = unwrap(expression);
    if (FS_MODULES.has(moduleOf(node))) return true;
    const member = memberOf(node);
    if (member) {
      if (member.key === 'fs') return true;
      return (member.key === 'promises' || member.key === 'default') && this.isFs(member.object);
    }
    if (!ts.isIdentifier(node)) return false;
    const binding = this.bindings.resolve(node);
    if (!this.fsRefs.has(binding)) {
      this.fsRefs.set(binding, false);
      this.fsRefs.set(binding, this.bindingIsFs(binding, node.text));
    }
    return this.fsRefs.get(binding);
  }

  bindingIsFs(binding, name) {
    this.spend(1 + binding.records.length);
    if (binding.module) return FS_MODULES.has(binding.module);
    if (binding.records.length === 0) return name === 'fs';
    return binding.records.some(({ term }) => [...sourcesOf(term)].some(({ node }) => node && this.isFs(node)));
  }

  memberName(node) {
    const member = memberOf(node);
    return member.key ?? this.knownText(node.argumentExpression);
  }

  /** The `fs` method name a call goes by, through aliases, or null. */
  calledName(callee) {
    let target = unwrap(callee);
    if (operatorOf(target) === ts.SyntaxKind.CommaToken) target = unwrap(target.right);
    if (memberOf(target)) return this.memberName(target);
    if (!ts.isIdentifier(target)) return null;
    const binding = this.bindings.resolve(target);
    if (!this.fsNames.has(binding)) this.fsNames.set(binding, this.aliasedName(binding));
    const found = this.fsNames.get(binding);
    // A write if any function it can be is one; a function of this file is not.
    if (isWriteName(found)) return found;
    if (this.localFunctions(binding).length > 0) return null;
    return found === undefined ? target.text : found;
  }

  /**
   * The write name an assignment chain leads to, else the name the binding was
   * imported or destructured under, else undefined. Null for a name that comes
   * from a module of the project. A loop, so that a long chain stays readable.
   */
  aliasedName(start) {
    const pending = [start];
    const seen = new Set(pending);
    const follow = (binding) => {
      if (!seen.has(binding)) pending.push(binding);
      seen.add(binding);
    };
    while (pending.length > 0) {
      const binding = pending.pop();
      this.spend(1);
      if (this.fsNames.has(binding) && isWriteName(this.fsNames.get(binding))) return this.fsNames.get(binding);
      const original = binding.importedAs ?? binding.destructuredFrom;
      if (isWriteName(original) && !isProjectModule(binding.module)) return original;
      const found = this.nameAmong(binding, follow);
      if (found) return found;
    }
    if (isProjectModule(start.module)) return null;
    return start.importedAs ?? start.destructuredFrom ?? undefined;
  }

  nameAmong(binding, follow) {
    const terms = binding.records.map((record) => record.term);
    if (binding.initial) terms.push(binding.initial.term);
    this.spend(terms.length);
    // What is taken from a module of the project is not `fs`, whatever its key.
    const fromProject = (node) => isProjectModule(moduleOf(memberOf(unwrap(node))?.object ?? node));
    for (const term of terms) {
      if (term.base?.node && fromProject(term.base.node)) continue;
      for (const { node, key } of sourcesOf(term)) {
        if (node && fromProject(node)) continue;
        if (isWriteName(key)) return key;
        for (const value of node ? branchesOf(node) : []) {
          const inner = unwrap(value);
          if (ts.isIdentifier(inner)) follow(this.bindings.resolve(inner));
          else if (memberOf(inner) && isWriteName(this.memberName(inner))) return this.memberName(inner);
        }
      }
    }
    return null;
  }

  // ── path ──

  /** `join` for `path.join`, an alias of it, or a bare `join` not declared here. */
  pathFunction(callee) {
    const ref = this.pathRef(callee);
    if (ref === PATH_MODULE) return null;
    if (ref !== null) return ref;
    const target = unwrap(callee);
    if (!ts.isIdentifier(target)) return null;
    const binding = this.bindings.resolve(target);
    return this.localFunctions(binding).length > 0 || binding.module ? null : target.text;
  }

  /** PATH_MODULE, the name of a function of it, or null. */
  pathRef(expression) {
    const node = unwrap(expression);
    if (PATH_MODULES.has(moduleOf(node))) return PATH_MODULE;
    const member = memberOf(node);
    if (member) {
      // `deps.path`, `path.posix` and `path_1.default` are the module too.
      if (member.key === 'path') return PATH_MODULE;
      if (this.pathRef(member.object) !== PATH_MODULE) return null;
      return ['posix', 'win32', 'default'].includes(member.key) ? PATH_MODULE : member.key;
    }
    if (!ts.isIdentifier(node)) return null;
    const binding = this.bindings.resolve(node);
    if (!this.pathRefs.has(binding)) {
      this.pathRefs.set(binding, null);
      this.pathRefs.set(binding, this.bindingPathRef(binding, node.text));
    }
    return this.pathRefs.get(binding);
  }

  bindingPathRef(binding, name) {
    this.spend(1);
    if (binding.module) {
      if (!PATH_MODULES.has(binding.module)) return null;
      const original = binding.importedAs ?? binding.destructuredFrom;
      return !original || original === 'posix' || original === 'win32' ? PATH_MODULE : original;
    }
    this.spend(binding.records.length);
    for (const { term } of binding.records) {
      for (const { node } of sourcesOf(term)) {
        const ref = node ? this.pathRef(node) : null;
        if (ref !== null) return ref;
      }
    }
    // A `path` that is assigned something else is not the module by its name.
    return name === 'path' && binding.records.length === 0 ? PATH_MODULE : null;
  }
}

module.exports = { Callees, TARGET_ARGUMENT, PATH_MODULE, fsName, sourcesOf };

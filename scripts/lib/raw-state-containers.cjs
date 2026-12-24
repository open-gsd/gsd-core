'use strict';

/**
 * What an object, array, Map or Set holds, key by key. Methods of the judge in
 * `./raw-state-write.cjs`, which mixes them in.
 */

const ts = require('typescript');
const { unwrap, operatorOf, propertyKey, memberOf, EITHER_SIDE } = require('./raw-state-bindings.cjs');

class Containers {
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
    const entries = this.entries(base);
    this.spend(entries.length);
    return entries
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
      case 'rest':
        return this.entries(term.base).map((entry) => ({ ...entry, key: null }));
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
    // Behind a spread, the index of an element is not the one in the text.
    const spread = node.elements.findIndex(ts.isSpreadElement);
    return node.elements.flatMap((element, index) => {
      const key = spread >= 0 && index > spread ? null : String(index);
      if (!ts.isSpreadElement(element)) return [{ key, term: this.bindings.expression(element) }];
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
}

module.exports = { Containers };

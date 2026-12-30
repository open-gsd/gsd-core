'use strict';

/**
 * `local/no-raw-fs-write` (#7875, ADR-7874 D7). `gsd_run` runs without a permission prompt. A write,
 * rename, delete, link or mkdir that it reaches goes through src/shell-command-projection.cts
 * (`platformWriteSync`, `platformAppendSync`, `platformEnsureDir`, `retryRenameSync`), which refuses a
 * link that leads out of the project. A call that stays raw stands in the allowlist, by file and `fs`
 * function (not by the function that holds the call), with its count and a reason.
 *
 * A second name of fs counts: `const io = fs`, `const io = deps.fs ?? fs`, a default `io = fs`.
 *
 * Not seen: a call through a value that was passed in under another name, such as `deps.write(...)`,
 * and a call whose key is in a variable, such as `fs[name](...)`.
 */

const MUTATORS = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'rename', 'renameSync', 'copyFile',
  'copyFileSync', 'cp', 'cpSync', 'link', 'linkSync', 'symlink', 'symlinkSync', 'mkdir', 'mkdirSync', 'rm',
  'rmSync', 'rmdir', 'rmdirSync', 'unlink', 'unlinkSync', 'truncate', 'truncateSync', 'createWriteStream',
]);
const OPENERS = new Set(['open', 'openSync']);
const FS_MODULE = /^(?:node:)?(?:original-fs|fs)(?:\/promises)?$/;
const FS_NAMES = new Set(['fs', 'nodeFs', 'fsp']);
const WRITE_FLAGS = /O_WRONLY|O_RDWR|O_CREAT|O_APPEND|O_TRUNC/;

const isFsRequire = (node) => node?.type === 'CallExpression' && node.callee.name === 'require'
  && typeof node.arguments[0]?.value === 'string' && FS_MODULE.test(node.arguments[0].value);

/** The expression below a type assertion, which TypeScript adds around a require. */
const bare = (node) => (node?.type?.startsWith('TS') ? bare(node.expression) : node);

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow a raw fs write outside the guarded seam and its reasoned list' },
    schema: [{
      type: 'object',
      properties: {
        allow: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              file: { type: 'string' }, call: { type: 'string' }, count: { type: 'integer' }, reason: { type: 'string' },
            },
            required: ['file', 'call', 'count', 'reason'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    }],
    messages: {
      raw: 'Raw `{{name}}`: `gsd_run` reaches module writes without a permission prompt. Use platformWriteSync, '
        + 'platformAppendSync, platformEnsureDir or retryRenameSync of src/shell-command-projection.cts, or add the '
        + 'call with a reason to eslint-rules/no-raw-fs-write.allowlist.json ({{found}} found, {{allowed}} listed).',
      stale: 'The list allows {{allowed}} `{{name}}` in {{file}} and the file holds {{found}}: lower the count.',
      reason: 'The entry for `{{name}}` in {{file}} states no reason.',
    },
  },

  create(context) {
    const file = context.filename.replace(/\\/g, '/').replace(`${context.cwd.replace(/\\/g, '/')}/`, '');
    const listed = (context.options[0]?.allow ?? []).filter((entry) => entry.file === file);
    const fsObjects = new Set(FS_NAMES);
    const imported = new Map();
    const calls = [];
    const bindings = [];

    /** True for an expression that can give an fs object: `fs`, `deps.fs ?? fs`, `x ? y : fs`. */
    function isFsValue(node) {
      const value = bare(node);
      if (value.type === 'Identifier') return fsObjects.has(value.name);
      if (value.type === 'LogicalExpression') return isFsValue(value.left) || isFsValue(value.right);
      if (value.type === 'ConditionalExpression') return isFsValue(value.consequent) || isFsValue(value.alternate);
      return isFsRequire(value);
    }

    /** The property that a member expression names, as `.a`, `['a']` or a template without expressions, or null. */
    const keyOf = (member) => {
      const key = member.property;
      if (!member.computed) return key.name;
      if (key.type === 'TemplateLiteral' && key.expressions.length === 0) return key.quasis[0].value.cooked;
      return typeof key.value === 'string' ? key.value : null;
    };

    /** The fs function that a call names, or null. */
    function nameOf(callee) {
      const target = bare(callee);
      if (target.type === 'Identifier') return imported.get(target.name) ?? null;
      if (target.type !== 'MemberExpression') return null;
      let object = bare(target.object);
      if (object.type === 'MemberExpression' && keyOf(object) === 'promises') object = bare(object.object);
      const isFs = isFsRequire(object) || (object.type === 'Identifier' && fsObjects.has(object.name));
      return isFs ? keyOf(target) : null;
    }

    function writes(node, name) {
      if (MUTATORS.has(name)) return true;
      if (!OPENERS.has(name) || node.arguments[1] === undefined) return false;
      const flags = bare(node.arguments[1]);
      if (flags.type === 'Literal' && typeof flags.value === 'string') return /[wa+]/.test(flags.value);
      return WRITE_FLAGS.test(context.sourceCode.getText(flags));
    }

    return {
      ImportDeclaration(node) {
        if (!FS_MODULE.test(node.source.value)) return;
        for (const spec of node.specifiers) {
          if (spec.type === 'ImportSpecifier') imported.set(spec.local.name, spec.imported.name);
          else fsObjects.add(spec.local.name);
        }
      },
      TSImportEqualsDeclaration(node) {
        const source = node.moduleReference.expression?.value;
        if (typeof source === 'string' && FS_MODULE.test(source)) fsObjects.add(node.id.name);
      },
      AssignmentPattern(node) {
        if (node.left.type === 'Identifier') bindings.push([node.left.name, node.right]);
      },
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && node.init) bindings.push([node.id.name, node.init]);
        if (!isFsRequire(bare(node.init))) return;
        if (node.id.type === 'Identifier') fsObjects.add(node.id.name);
        else if (node.id.type === 'ObjectPattern') {
          for (const property of node.id.properties) {
            if (property.type === 'Property') imported.set(property.value.name, property.key.name);
          }
        }
      },
      CallExpression(node) {
        calls.push(node);
      },
      'Program:exit'(program) {
        // A second name of an fs object is one too. Repeat until no name is added: an alias of an alias.
        for (let size = -1; size !== fsObjects.size;) {
          size = fsObjects.size;
          for (const [name, value] of bindings) if (isFsValue(value)) fsObjects.add(name);
        }
        const found = new Map();
        for (const node of calls) {
          const name = nameOf(node.callee);
          if (name === null || !writes(node, name)) continue;
          found.set(name, [...(found.get(name) ?? []), node]);
        }
        for (const [name, nodes] of found) {
          const allowed = listed.find((entry) => entry.call === name)?.count ?? 0;
          if (nodes.length <= allowed) continue;
          for (const node of nodes) context.report({ node, messageId: 'raw', data: { name, found: nodes.length, allowed } });
        }
        for (const entry of listed) {
          const count = found.get(entry.call)?.length ?? 0;
          const data = { name: entry.call, file, found: count, allowed: entry.count };
          if (count < entry.count) context.report({ node: program, messageId: 'stale', data });
          if (entry.reason.trim() === '') context.report({ node: program, messageId: 'reason', data });
        }
      },
    };
  },
};

'use strict';

/**
 * no-raw-root-resolution (ADR-4908 §6, #6047, Phase 5 of epic #4908).
 * Only src/project-context.cts decides which root a process acts in. Rejected elsewhere:
 *   1. a CALL to a retired root resolver, as `name(...)` or `obj.name(...)`;
 *   2. an argv ARRAY holding `rev-parse` with `--show-toplevel` or `--git-common-dir`, or a
 *      static command string naming both passed to exec/execSync/execFile/spawn(Sync).
 * Not reported: comments, strings that are not argv elements, object keys, other `rev-parse`
 * queries, and the seam file itself. Scope (src/, bin/, gsd-core/bin/, hooks/) is in eslint.config.mjs.
 * Known limit: syntactic. A run-time-assembled argv (`['rev-parse', flag]`) is not seen; the
 * verb-universe positive controls measure behavior instead.
 * Use `resolveProjectContext` for process roots, `probeGitTopLevel` / `probeGitDirs` for another path.
 */

const BANNED_RESOLVERS = new Set([
  'findProjectRoot',
  'resolveProjectRoot',
  'setExplicitProjectRoot',
  'resolveWorktreeLinkage',
  'resolveWorktreeContext',
  'resolveWorktreeRoot',
  'resolveMainWorktreeCwd',
]);

const BANNED_REV_PARSE_FLAGS = new Set(['--show-toplevel', '--git-common-dir']);

const SHELL_CALLS = new Set(['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync']);
const SHELL_ROOT_QUERY = /\brev-parse\b[^\n]*?(--show-toplevel|--git-common-dir)/;

const SEAM_FILE =/(?:^|\/)src\/project-context\.cts$/;

/** The static string an element carries, or null (identifiers, calls, templates with expressions). */
function staticString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function calleeName(callee) {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
    return callee.property.name;
  }
  return null;
}

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Reject root resolution outside the Project Context seam (ADR-4908 §6)',
      category: 'Architecture',
    },
    schema: [],
    messages: {
      rawResolver:
        '`{{name}}` resolves a root outside the Project Context seam (ADR-4908). Take the root from a ' +
        '`ProjectContext` field (`ctx.worktreeRoot`, `ctx.repoRoot`, `ctx.projectRoot`, `ctx.planningRoot`) ' +
        'obtained from `resolveProjectContext`.',
      rawRevParse:
        '`git rev-parse {{flag}}` resolves a root outside the Project Context seam (ADR-4908). Use ' +
        '`resolveProjectContext` for the process roots, or `probeGitTopLevel` / `probeGitDirs` from ' +
        'src/project-context.cts to ask which work tree owns another path.',
    },
  },

  create(context) {
    const filename = (context.getFilename ? context.getFilename() : context.filename).replace(/\\/g, '/');
    if (SEAM_FILE.test(filename)) return {};

    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (name !== null && BANNED_RESOLVERS.has(name)) {
          context.report({ node: node.callee, messageId: 'rawResolver', data: { name } });
        }
        if (name !== null && SHELL_CALLS.has(name)) {
          const command = staticString(node.arguments[0]);
          const hit = command === null ? null : SHELL_ROOT_QUERY.exec(command);
          if (hit) context.report({ node: node.arguments[0], messageId: 'rawRevParse', data: { flag: hit[1] } });
        }
      },
      ArrayExpression(node) {
        const words = node.elements.map(staticString);
        if (!words.includes('rev-parse')) return;
        for (let i = 0; i < words.length; i += 1) {
          const word = words[i];
          if (word !== null && BANNED_REV_PARSE_FLAGS.has(word)) {
            context.report({ node: node.elements[i], messageId: 'rawRevParse', data: { flag: word } });
          }
        }
      },
    };
  },
};

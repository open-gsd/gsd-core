'use strict';

/**
 * no-literal-command-form (#6054, ADR-4909 D5).
 *
 * A runtime registers GSD commands in its own form, so text in src/ is built by
 * formatGsdSlash / runtimeCommand and never spells one form itself. A hook is
 * rewritten at install, so it may hold the authoring form `/gsd:<cmd>` only.
 * Files that define the forms are exempt.
 */

// The shipped list, which also names the commands written at run time.
const { COMMAND_NAMES } = require('../gsd-core/bin/lib/command-names.generated.cjs');

const DEFINES_FORMS = /(?:^|\/)src\/(?:runtime-slash|runtime-artifact-conversion)\.cts$/;

const NAMES = [...COMMAND_NAMES].sort((a, b) => b.length - a.length).join('|');

// A command is a known name, or a prefix left open for an interpolated one.
const NAME = `(?:(?:${NAMES})(?![A-Za-z0-9_-]|/|\\.[A-Za-z0-9])|$)`;
// Not part of a path: nothing path-like directly before the sigil.
const START = '(?<![A-Za-z0-9_./~}-])';

const RUNTIME_FORMS = `(?:\\/gsd-core:gsd-|\\/skill:gsd-|\\/gsd-|\\$gsd-)`;
const AUTHORING_FORMS = `(?:\\/gsd:|(?<![A-Za-z0-9_/$-])gsd:)`;

module.exports = {
  meta: {
    type: 'problem',
    docs: { description: 'disallow a literal command form; format it for the runtime' },
    schema: [],
    messages: {
      literalCommandForm:
        'Literal command form "{{found}}". Build it with formatGsdSlash or runtimeCommand (src/runtime-slash.cts).',
    },
  },

  create(context) {
    const file = context.filename.split('\\').join('/');
    if (DEFINES_FORMS.test(file)) return {};
    const isHook = /(?:^|\/)hooks\//.test(file);
    const forms = isHook ? RUNTIME_FORMS : `(?:${RUNTIME_FORMS}|${AUTHORING_FORMS})`;
    const pattern = new RegExp(`${START}${forms}${NAME}`);

    const check = (node, text) => {
      const match = pattern.exec(text);
      if (match) context.report({ node, messageId: 'literalCommandForm', data: { found: match[0] } });
    };

    return {
      Literal(node) {
        if (typeof node.value === 'string') check(node, node.value);
      },
      TemplateLiteral(node) {
        node.quasis.forEach((quasi, index) => {
          const text = quasi.value.cooked ?? quasi.value.raw;
          // After an interpolation the text continues it, as in `${dir}/gsd-quick`.
          check(quasi, index === 0 ? text : `}${text}`);
        });
      },
    };
  },
};

'use strict';

/**
 * Command Roster Module
 *
 * Read-only helper for discovering canonical commands/gsd command stems and
 * applying the shared GSD slash-command namespace transform.
 */

// The names ship with the compiled code (#6054): a local install holds no command file to list,
// and a rewrite with no names changes nothing. scripts/gen-command-names.cjs writes the module
// from commands/gsd/, and `--check` keeps it in step.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6054 generated .cjs, no typed import
const { COMMAND_NAMES } = require('./command-names.generated.cjs') as { COMMAND_NAMES: readonly string[] };

// eslint-disable-next-line @typescript-eslint/no-require-imports
const slashCommandTransformer = require('../../../scripts/fix-slash-commands.cjs') as {
  readCmdNames: () => string[];
  transformContentToHyphen: (src: string, cmdNames: string[]) => string;
  transformContent: (src: string, cmdNames: string[]) => string;
  buildPattern: (cmdNames: string[]) => RegExp | null;
  buildColonPattern: (cmdNames: string[]) => RegExp | null;
};

function readGsdCommandNames(): string[] {
  return [...COMMAND_NAMES];
}

export = {
  readGsdCommandNames,
  transformContentToHyphen: slashCommandTransformer.transformContentToHyphen,
  transformContent: slashCommandTransformer.transformContent,
  buildPattern: slashCommandTransformer.buildPattern,
  buildColonPattern: slashCommandTransformer.buildColonPattern,
};

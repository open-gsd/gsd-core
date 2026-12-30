/** MUST COMPILE (#7891): the control for the bad-*.cts fixtures of this folder. */

import adapter = require('../../../src/cjs-command-router-adapter.cjs');
import logger = require('../../../src/observability/logger.cjs');

const options = {
  args: ['unit', 'ok'],
  subcommands: ['ok'],
  handlers: { ok: () => {} },
  unknownMessage: () => 'unknown',
  error: () => {},
  cwd: '/project',
};

adapter.routeCjsCommandFamily(options);
adapter.routeHubCommandFamily({ ...options, family: 'unit' });
logger.resolveDispatchLogger('/project');

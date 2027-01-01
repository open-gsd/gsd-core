/** MUST NOT COMPILE (#7891): a router call without the project folder. */

import adapter = require('../../../src/cjs-command-router-adapter.cjs');

adapter.routeHubCommandFamily({
  family: 'unit',
  args: ['unit', 'ok'],
  subcommands: ['ok'],
  handlers: { ok: () => {} },
  unknownMessage: () => 'unknown',
  error: () => {},
});

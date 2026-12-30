/** MUST NOT COMPILE (#7891): the live logger seam has no default folder. */

import logger = require('../../../src/observability/logger.cjs');

logger.resolveDispatchLogger();

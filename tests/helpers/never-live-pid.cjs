'use strict';

// Above every OS pid limit, still accepted by process.kill, so a real probe answers ESRCH.
const NEVER_LIVE_PID = 2147483647;

module.exports = { NEVER_LIVE_PID };

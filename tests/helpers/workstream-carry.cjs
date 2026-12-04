'use strict';

// Fixtures of the `init --ws` carry (#5328), shared by its test files.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../../gsd-core/bin/lib/active-workstream-store.cjs');
const { contextForRoot } = require('../../gsd-core/bin/lib/project-context.cjs');

/**
 * The carry directory of `base`: a record for a throwaway session creates it, and the session's own files stay inside
 * it. The record is cleared after the test.
 */
function carryDirOf(t, base, session, now) {
  const key = `${store.INIT_WORKSTREAM_KEY_PREFIX}${session}`;
  t.after(() => store.createSessionScopedPointerAdapter(contextForRoot(base), key).clear());
  store.recordInitWorkstream(contextForRoot(base), session, 'alpha', now);
  const sessions = path.join(os.tmpdir(), 'gsd-workstream-sessions');
  return fs.readdirSync(sessions).map((d) => path.join(sessions, d)).find((d) => fs.existsSync(path.join(d, key)));
}

module.exports = { carryDirOf };

'use strict';

// Fixtures of the `init --ws` carry (#5328), shared by its test files.

const store = require('../../gsd-core/bin/lib/active-workstream-store.cjs');
const { resolveProjectContext } = require('../../gsd-core/bin/lib/project-context.cjs');

/**
 * The carry directory of `base`: a record for a throwaway session creates it, and the session's own files stay inside
 * it. The record is cleared after the test.
 */
function carryDirOf(t, base, session, now) {
  const key = `${store.INIT_WORKSTREAM_KEY_PREFIX}${session}`;
  t.after(() => store.createSessionScopedPointerAdapter(resolveProjectContext(base, { explicit: base }), key).clear());
  store.recordInitWorkstream(resolveProjectContext(base, { explicit: base }), session, 'alpha', now);
  return store.getSessionScopedWorkstreamFile(resolveProjectContext(base, { explicit: base }), key).dirPath;
}

module.exports = { carryDirOf };

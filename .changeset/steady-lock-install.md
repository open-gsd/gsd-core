---
type: Fixed
pr: 7128
---
**The post-merge build and test gate installs dependencies when a wave's merge changed the lockfile** — the gate built against the main checkout's pre-merge `node_modules`, so a plan that added a dependency made the build and tests fail with missing-module errors that described the environment, not the merge; it now runs the project's frozen-lockfile install first and reports an install failure separately from build and test failures. (#6511)

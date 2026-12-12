"use strict";
/**
 * Project-Root Resolution Module — resolves a project root from a starting
 * directory by walking the ancestor chain and applying five heuristics:
 *   (0) own .planning/ guard (#1362)
 *   (1) parent .planning/config.json sub_repos
 *   (2) legacy multiRepo: true + ancestor .git
 *   (3) .git heuristic with parent .planning/
 *   (4) nearest ancestor .planning/ (#1414, Resolution Provenance P1)
 * Bounded by FIND_PROJECT_ROOT_MAX_DEPTH ancestors. Sync I/O.
 *
 * ADR-457 build-at-publish: the hand-written bin/lib/project-root.cjs
 * collapsed to a TypeScript source of truth. Behaviour is preserved
 * byte-for-behaviour from the prior hand-written .cjs; only types are added.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.consentProjectRoot = consentProjectRoot;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const project_context_cjs_1 = require("./project-context.cjs");
// #6043 / #6820 (ADR-4908): the ancestor walk, `--project-dir` and every other root
// rule live in `project-context.cts`. `findProjectRoot`, `resolveProjectRoot` and
// `setExplicitProjectRoot` are gone; this module keeps the one helper the capability
// consent store needs. It uses the seam's own git-free walk (`walkUpForPlanning`), not
// `resolveProjectContext`: the capability loader runs on every CLI call, and a second
// resolution would start git again for a layout left to git (tests/git-layout-parity).
/**
 * #1459 (IC-01 / CB-4): THE single canonical derivation of the PROJECT ROOT used to bind/lookup a
 * project-scope consent record. Install (the CLI/lifecycle RECORD site), the loader (the LOOKUP
 * site), and `trust revoke` (CB-4) MUST all derive the consent root through this one helper so the
 * recorded key always matches the looked-up key — otherwise installing from a SUBDIR records consent
 * at `realpath(subdir)` while the loader looks it up at `realpath(projectRoot)` and the freshly
 * installed cap is immediately INACTIVE (install-then-inactive).
 *
 * The rule: `realpath(walkUpForPlanning(cwd).root)` (the walk is total — it returns `cwd` itself when
 * no project root is found, so there is no null branch), falling back to `path.resolve(cwd)` when the
 * resolved root cannot be realpath'd (e.g. it does not exist yet). The consent store realpaths
 * whatever it is given, so passing the SAME logical root from every site is what guarantees the match.
 */
function consentProjectRoot(cwd) {
    const root = (0, project_context_cjs_1.walkUpForPlanning)(cwd).root;
    try {
        return node_fs_1.default.realpathSync(root);
    }
    catch {
        return node_path_1.default.resolve(root);
    }
}

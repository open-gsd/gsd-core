'use strict';

/**
 * Behavior locks for the gsd-tools host routers migrated onto the flag-declaration seam in
 * batch 1 (#6087, P1a of #6051). Each case pins the observable result of a VALID argv form on the
 * code as it stood BEFORE the migration: exit code, typed reason (--json-errors) and the stdout
 * shape. The migration (ADR-4909 D1) must leave every one of them unchanged; only argv that no
 * router reads (undeclared flags, stray positionals) becomes a rejection, and the parity test
 * (tests/cli-surface-parity.test.cjs) covers those.
 *
 * Batch 2 (CASES_B2) pins the remaining routers the same way: list-flag runs, multi-word values,
 * eq-forms, repeatable and last-wins flags, bare presence flags and the `--` passthrough.
 *
 * Verbs that already have dedicated flag coverage are not repeated here (see the commit body).
 * Cases that would touch the user's global store (learnings, research-store hits) are limited to
 * the usage paths, and HOME / GSD_HOME point at a throwaway directory for the whole suite.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGit, runHook, runNode } = require('./helpers/process-seam.cjs');

const { runTools, TOOLS_PATH } = require('./helpers/gsd-tools-cli.cjs');
const { GIT_TIMEOUT_MS, HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runMinimalInstall } = require('./helpers/install-shared.cjs');

const CASES = [
  {"id":"resolve-granularity bare","argv":["resolve-granularity"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"resolve-granularity flag","argv":["resolve-granularity","--granularity","coarse"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"resolve-granularity positional then flag","argv":["resolve-granularity","standard","--granularity","fine"],"expect":{"exit":0,"reason":null,"shape":"keys:granularity,phase_type,unknown_phase_type"}},
  {"id":"resolve-granularity flag then positional","argv":["resolve-granularity","--granularity","fine","standard"],"expect":{"exit":0,"reason":null,"shape":"keys:granularity,phase_type,unknown_phase_type"}},
  {"id":"resolve-granularity positional only","argv":["resolve-granularity","standard"],"expect":{"exit":0,"reason":null,"shape":"keys:granularity,phase_type,unknown_phase_type"}},
  {"id":"config-path","argv":["config-path"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"migrate-config","argv":["migrate-config"],"expect":{"exit":0,"reason":null,"shape":"keys:migrated,normalizations,skipped,wrote"}},
  {"id":"config-set dry-run","argv":["config-set","workflow.research","false","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:dry_run,key,value,would_update"}},
  {"id":"config-set","argv":["config-set","workflow.research","false"],"expect":{"exit":0,"reason":null,"shape":"keys:key,updated,value"}},
  {"id":"config-new-project dry-run after","argv":["config-new-project","{}","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:config,dry_run,path,would_create"}},
  {"id":"config-new-project dry-run before","argv":["config-new-project","--dry-run","{}"],"expect":{"exit":0,"reason":null,"shape":"keys:config,dry_run,path,would_create"}},
  {"id":"config-new-project dry-run only","argv":["config-new-project","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:config,dry_run,path,would_create"}},
  {"id":"config-new-project choices","argv":["config-new-project","{\"mode\":\"yolo\"}","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:config,dry_run,path,would_create"}},
  {"id":"config-new-project two positionals","argv":["config-new-project","{}","{}"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"config-new-project negative number","argv":["config-new-project","-1"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"check-commit","argv":["check-commit"],"expect":{"exit":0,"reason":null,"shape":"keys:allowed,reason"}},
  {"id":"commit-docs-guard enable","argv":["commit-docs-guard","enable"],"git":true,"expect":{"exit":0,"reason":null,"shape":"keys:action,enabled,path"}},
  {"id":"commit-docs-guard disable","argv":["commit-docs-guard","disable"],"git":true,"expect":{"exit":0,"reason":null,"shape":"keys:action,disabled,path"}},
  {"id":"commit-docs-guard unknown","argv":["commit-docs-guard","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"commit-docs-guard none","argv":["commit-docs-guard"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"runtime-identity","argv":["runtime-identity"],"expect":{"exit":0,"reason":null,"shape":"keys:packageName,version"}},
  {"id":"current-timestamp","argv":["current-timestamp"],"expect":{"exit":0,"reason":null,"shape":"keys:timestamp"}},
  {"id":"current-timestamp date","argv":["current-timestamp","date"],"expect":{"exit":0,"reason":null,"shape":"keys:timestamp"}},
  {"id":"current-timestamp filename","argv":["current-timestamp","filename"],"expect":{"exit":0,"reason":null,"shape":"keys:timestamp"}},
  {"id":"list-todos","argv":["list-todos"],"expect":{"exit":0,"reason":null,"shape":"keys:count,todos"}},
  {"id":"list-todos area","argv":["list-todos","ui"],"expect":{"exit":0,"reason":null,"shape":"keys:count,todos"}},
  {"id":"list-seeds","argv":["list-seeds"],"expect":{"exit":0,"reason":null,"shape":"keys:count,seeds,summary"}},
  {"id":"list-seeds status","argv":["list-seeds","active"],"expect":{"exit":0,"reason":null,"shape":"keys:count,seeds,summary"}},
  {"id":"verify-path-exists present","argv":["verify-path-exists",".planning"],"expect":{"exit":0,"reason":null,"shape":"keys:exists,type"}},
  {"id":"verify-path-exists absent","argv":["verify-path-exists","nope"],"expect":{"exit":0,"reason":null,"shape":"keys:exists,type"}},
  {"id":"quick-tasks-migrate no state","argv":["quick-tasks-migrate"],"expect":{"exit":0,"reason":null,"shape":"keys:migrated,ok,reason"}},
  {"id":"normalize-test-command","argv":["normalize-test-command","npm test"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"resolve-package-manager","argv":["resolve-package-manager","test"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"history-digest","argv":["history-digest"],"expect":{"exit":0,"reason":null,"shape":"keys:decisions,phases,tech_stack"}},
  {"id":"progress bare","argv":["progress"],"expect":{"exit":0,"reason":null,"shape":"keys:milestone_name,milestone_version,percent,phase_scope,phases,total_plans,total_summaries"}},
  {"id":"progress json","argv":["progress","json"],"expect":{"exit":0,"reason":null,"shape":"keys:milestone_name,milestone_version,percent,phase_scope,phases,total_plans,total_summaries"}},
  {"id":"progress table","argv":["progress","table"],"expect":{"exit":0,"reason":null,"shape":"keys:rendered"}},
  {"id":"progress bar","argv":["progress","bar"],"expect":{"exit":0,"reason":null,"shape":"keys:bar,completed,percent,total"}},
  {"id":"stats bare","argv":["stats"],"expect":{"exit":0,"reason":null,"shape":"keys:git_commits,git_first_commit_date,last_activity,milestone_name,milestone_version,percent,phase_scope,phases,phases_completed,phases_total,plan_percent,requirements_complete,requirements_total,total_plans,total_summaries"}},
  {"id":"stats json","argv":["stats","json"],"expect":{"exit":0,"reason":null,"shape":"keys:git_commits,git_first_commit_date,last_activity,milestone_name,milestone_version,percent,phase_scope,phases,phases_completed,phases_total,plan_percent,requirements_complete,requirements_total,total_plans,total_summaries"}},
  {"id":"stats table","argv":["stats","table"],"expect":{"exit":0,"reason":null,"shape":"keys:rendered"}},
  {"id":"phase-plan-index","argv":["phase-plan-index","1"],"expect":{"exit":0,"reason":null,"shape":"keys:error,has_checkpoints,incomplete,phase,plans,ready_plans,runnable,waves"}},
  {"id":"state-snapshot","argv":["state-snapshot"],"files":{".planning/STATE.md":"---\nstatus: executing\n---\n# Project State\n\n## Current Position\n\nPhase: 1\nStatus: executing\n"},"expect":{"exit":0,"reason":null,"shape":"keys:blockers,current_phase,current_phase_name,current_plan,decisions,last_activity,last_activity_desc,paused_at,progress_percent,session,status,total_phases,total_plans_in_phase"}},
  {"id":"skills-root claude","argv":["skills-root","claude"],"expect":{"exit":0,"reason":null,"shape":"keys:skills_root"}},
  {"id":"skills-root unknown","argv":["skills-root","bogus-runtime"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"skills-root none","argv":["skills-root"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"research-store get bad key","argv":["research-store","get","zzz"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"research-store get no key","argv":["research-store","get"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"research-store put bad key","argv":["research-store","put","zzz"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"research-store put missing flags","argv":["research-store","put","aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","--content","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"research-store unknown","argv":["research-store","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"research-plan no input","argv":["research-plan"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"research-plan missing file","argv":["research-plan","--input","missing.json"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"research-plan bad shape","argv":["research-plan","--input","in.json"],"files":{"in.json":"[]"},"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"template select","argv":["template","select","summary"],"expect":{"exit":0,"reason":null,"shape":"keys:error,template,type"}},
  {"id":"template select none","argv":["template","select"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"template fill","argv":["template","fill","summary","--phase","1","--plan","01","--name","x"],"expect":{"exit":0,"reason":null,"shape":"keys:error,phase"}},
  {"id":"template unknown","argv":["template","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"todo complete dry-run","argv":["todo","complete","nope.md","--dry-run"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"todo complete missing","argv":["todo","complete","nope.md"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"todo match-phase","argv":["todo","match-phase","1"],"expect":{"exit":0,"reason":null,"shape":"keys:matches,phase,todo_count"}},
  {"id":"todo unknown","argv":["todo","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"learnings query no tag","argv":["learnings","query"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"learnings prune no duration","argv":["learnings","prune"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"learnings delete no id","argv":["learnings","delete"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"learnings unknown","argv":["learnings","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"workstream list","argv":["workstream","list"],"expect":{"exit":0,"reason":null,"shape":"keys:message,mode,workstreams"}},
  {"id":"workstream create","argv":["workstream","create","ws1","--no-migrate"],"expect":{"exit":0,"reason":null,"shape":"keys:active,created,migration,path,phases_path,state_path,workstream"}},
  {"id":"workstream create migrate-name","argv":["workstream","create","ws2","--migrate-name","old"],"expect":{"exit":0,"reason":null,"shape":"keys:active,created,migration,path,phases_path,state_path,workstream"}},
  {"id":"workstream get","argv":["workstream","get"],"expect":{"exit":0,"reason":null,"shape":"keys:active,mode"}},
  {"id":"workstream progress","argv":["workstream","progress"],"expect":{"exit":0,"reason":null,"shape":"keys:message,mode,workstreams"}},
  {"id":"workstream status","argv":["workstream","status","nope"],"expect":{"exit":0,"reason":null,"shape":"keys:found,workstream"}},
  {"id":"workstream set","argv":["workstream","set","nope"],"expect":{"exit":0,"reason":null,"shape":"keys:active,error,workstream"}},
  {"id":"workstream complete","argv":["workstream","complete","nope"],"expect":{"exit":0,"reason":null,"shape":"keys:completed,error,workstream"}},
  {"id":"workstream unknown","argv":["workstream","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"drift-guard authority","argv":["drift-guard","authority"],"expect":{"exit":0,"reason":null,"shape":"scalar:string"}},
  {"id":"drift-guard severity","argv":["drift-guard","severity","--status","VERIFIED"],"expect":{"exit":0,"reason":null,"shape":"keys:hardBlock,severity"}},
  {"id":"drift-guard severity authority","argv":["drift-guard","severity","--status","MISSING","--authority","intel"],"expect":{"exit":0,"reason":null,"shape":"keys:hardBlock,severity"}},
  {"id":"drift-guard severity no status","argv":["drift-guard","severity"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --status"}},
  {"id":"drift-guard phase-status","argv":["drift-guard","phase-status"],"files":{".planning/STATE.md":"---\nstatus: executing\n---\n# Project State\n\n## Current Position\n\nPhase: 1\nStatus: executing\n",".planning/ROADMAP.md":"# Roadmap\n\n### Phase 1: First\n\n**Goal:** thing\n"},"expect":{"exit":0,"reason":null,"shape":"keys:authority,phase,reason,roadmapRank,roadmapStatus,stateRank,stateStatus,verdict"}},
  {"id":"drift-guard phase-status phase","argv":["drift-guard","phase-status","--phase","1"],"files":{".planning/STATE.md":"---\nstatus: executing\n---\n# Project State\n\n## Current Position\n\nPhase: 1\nStatus: executing\n",".planning/ROADMAP.md":"# Roadmap\n\n### Phase 1: First\n\n**Goal:** thing\n"},"expect":{"exit":0,"reason":null,"shape":"keys:authority,phase,reason,roadmapRank,roadmapStatus,stateRank,stateStatus,verdict"}},
  {"id":"drift-guard unknown","argv":["drift-guard","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"milestone archive-quick dry-run","argv":["milestone","archive-quick","v1.0","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:archive_dir,dry_run,version,would_archive"}},
  {"id":"milestone archive-quick","argv":["milestone","archive-quick","v1.0"],"expect":{"exit":0,"reason":null,"shape":"keys:archive_dir,archived,entries,state_updated,version,warnings"}},
  {"id":"milestone unknown","argv":["milestone","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"dispatch-should-flatten","argv":["dispatch-should-flatten"],"expect":{"exit":0,"reason":null,"shape":"scalar:boolean"}},
  {"id":"dispatch-should-flatten json","argv":["dispatch-should-flatten","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:dispatch,runtime,shouldFlatten"}},
  {"id":"dispatch-capacity","argv":["dispatch-capacity"],"expect":{"exit":0,"reason":null,"shape":"scalar:number"}},
  {"id":"dispatch-capacity json","argv":["dispatch-capacity","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:capacity,declared,reason,runtime,source"}},
  {"id":"dispatch-isolation","argv":["dispatch-isolation"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  // #4904 (merged after #6100): both isolation verbs add held/decidedAt to --json, beside #6303's
  // executorRuntime/fallback, and dispatch-isolation reads --renew-held <ms>.
  {"id":"dispatch-isolation json","argv":["dispatch-isolation","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"dispatch-isolation force","argv":["dispatch-isolation","--json","--force-isolation","none"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"dispatch-isolation phase plan","argv":["dispatch-isolation","--json","--phase","1","--plan","01"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"dispatch-isolation cwd-target prompt","argv":["dispatch-isolation","--json","--cwd-target","wt","--prompt","hi"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"dispatch-isolation renew-held","argv":["dispatch-isolation","--json","--force-isolation","none","--renew-held","1234"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"inspect-dispatch-isolation","argv":["inspect-dispatch-isolation"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"inspect-dispatch-isolation json","argv":["inspect-dispatch-isolation","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"inspect-dispatch-isolation target","argv":["inspect-dispatch-isolation","--json","--cwd-target","wt","--prompt","hi"],"expect":{"exit":0,"reason":null,"shape":"keys:decidedAt,exec,executorRuntime,fallback,harnessFlag,held,isolation,runtime"}},
  {"id":"inspect-dispatch-isolation rejects phase","argv":["inspect-dispatch-isolation","--phase","1"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"resolve-dispatch-type none","argv":["resolve-dispatch-type"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"resolve-dispatch-type requested","argv":["resolve-dispatch-type","--requested","gsd-planner"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"resolve-dispatch-type json","argv":["resolve-dispatch-type","--requested","gsd-planner","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:dispatch,requested,resolved,runtime"}},
  {"id":"resolve-agent none","argv":["resolve-agent"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"resolve-agent name","argv":["resolve-agent","--name","gsd-planner"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"resolve-agent json","argv":["resolve-agent","--name","nonexistent-agent","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:fallback,requested,resolved,runtime"}},
  {"id":"assumption-delta scan","argv":["assumption-delta","scan","1"],"files":{".planning/ROADMAP.md":"# Roadmap\n\n### Phase 1: First\n\n**Goal:** thing\n"},"expect":{"exit":0,"reason":null,"shape":"keys:detected,signals,terms"}},
  {"id":"assumption-delta scan terms","argv":["assumption-delta","scan","1","--terms","a,b"],"files":{".planning/ROADMAP.md":"# Roadmap\n\n### Phase 1: First\n\n**Goal:** thing\n"},"expect":{"exit":0,"reason":null,"shape":"keys:detected,signals,terms"}},
  {"id":"assumption-delta scan terms first","argv":["assumption-delta","scan","--terms","a,b","1"],"files":{".planning/ROADMAP.md":"# Roadmap\n\n### Phase 1: First\n\n**Goal:** thing\n"},"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"assumption-delta no phase","argv":["assumption-delta","scan"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"assumption-delta unknown","argv":["assumption-delta","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"verify-summary","argv":["verify-summary","S.md"],"files":{"S.md":"---\nphase: 01\nplan: 01\nprovides: [a]\nrequires: []\n---\n# Summary\n\nOne-liner: did it\n"},"expect":{"exit":0,"reason":null,"shape":"keys:checks,errors,passed"}},
  {"id":"verify-summary check-count","argv":["verify-summary","S.md","--check-count","3"],"files":{"S.md":"---\nphase: 01\nplan: 01\nprovides: [a]\nrequires: []\n---\n# Summary\n\nOne-liner: did it\n"},"expect":{"exit":0,"reason":null,"shape":"keys:checks,errors,passed"}},
  {"id":"summary-extract","argv":["summary-extract","S.md"],"files":{"S.md":"---\nphase: 01\nplan: 01\nprovides: [a]\nrequires: []\n---\n# Summary\n\nOne-liner: did it\n"},"expect":{"exit":0,"reason":null,"shape":"keys:decisions,key_files,one_liner,path,patterns,requirements_completed,tech_added"}},
  {"id":"summary-extract fields","argv":["summary-extract","S.md","--fields","provides,phase"],"files":{"S.md":"---\nphase: 01\nplan: 01\nprovides: [a]\nrequires: []\n---\n# Summary\n\nOne-liner: did it\n"},"expect":{"exit":0,"reason":null,"shape":"keys:path"}},
  {"id":"websearch bare","argv":["websearch","query"],"expect":{"exit":0,"reason":null,"shape":"keys:available,reason"}},
  {"id":"websearch flags","argv":["websearch","query","--limit","3","--freshness","week"],"expect":{"exit":0,"reason":null,"shape":"keys:available,reason"}},
  {"id":"teams-status","argv":["teams-status"],"expect":{"exit":0,"reason":null,"shape":"keys:active,env_present,runtime,source"}},
  {"id":"teams-status active","argv":["teams-status","--active"],"expect":{"exit":1,"reason":null,"shape":"empty"}},
  {"id":"user-story valid","argv":["user-story","validate","--story","As a user, I want to log in, so that I can work."],"expect":{"exit":0,"reason":null,"shape":"keys:errors,slots,valid"}},
  {"id":"user-story invalid","argv":["user-story","validate","--story","nonsense"],"expect":{"exit":0,"reason":null,"shape":"keys:errors,slots,valid"}},
  {"id":"user-story empty","argv":["user-story","validate"],"expect":{"exit":0,"reason":null,"shape":"keys:errors,slots,valid"}},
  {"id":"user-story unknown","argv":["user-story","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
];

function lastJsonLine(text) {
  const rows = text.split('\n').filter((l) => l.trim().startsWith('{'));
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(rows[i]);
    } catch {
      // keep scanning
    }
  }
  return null;
}

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

function shapeOf(stdout) {
  if (!stdout) return 'empty';
  try {
    const value = JSON.parse(stdout);
    if (Array.isArray(value)) return 'array';
    if (value !== null && typeof value === 'object') return 'keys:' + Object.keys(value).sort().join(',');
    return 'scalar:' + typeof value;
  } catch {
    return 'text';
  }
}

describe('gsd-tools host routers, batch 1: valid argv forms keep their behavior', () => {
  const saved = {};
  let scratchHome;
  before(() => {
    scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6087-locks-home-'));
    for (const key of ['HOME', 'USERPROFILE', 'GSD_HOME', 'BRAVE_API_KEY']) saved[key] = process.env[key];
    process.env.HOME = scratchHome;
    process.env.USERPROFILE = scratchHome;
    process.env.GSD_HOME = scratchHome;
    process.env.BRAVE_API_KEY = '';
  });
  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(scratchHome);
  });

  for (const c of CASES) {
    test(c.id, () => {
      const project = createTempProject();
      try {
        writeFiles(project, c.files ?? {});
        if (c.git) runCommand(['git', 'init', '-q'], project);
        const r = runTools(['--json-errors', ...c.argv], project);
        const body = lastJsonLine(r.stderr);
        const reason = body && body.ok === false ? body.reason : null;
        const { message, ...expected } = c.expect;
        if (message !== undefined) {
          assert.ok(body && String(body.message).includes(message), `${c.id}: expected message to mention "${message}", got ${r.stderr.slice(0, 200)}`);
        }
        assert.deepEqual(
          { exit: r.exitCode, reason, shape: shapeOf(r.stdout) },
          expected,
          `${c.id}: stdout=${r.stdout.slice(0, 200)} stderr=${r.stderr.slice(0, 200)}`,
        );
      } finally {
        cleanup(project);
      }
    });
  }
});

// Batch 2 cases carry optional fixtures beyond `files`: `git` (init + identity), `pre` (argv lists run
// after the files are written), `remove` (files deleted after `pre`), plus extra expectations:
// `stdout` (exact, trimmed), `post` (stdout of a follow-up command) and `exists` (paths present after).
const CASES_B2 = [
  {"id":"re bare","argv":["resolve-execution","gsd-executor"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re effort sp","argv":["resolve-execution","gsd-executor","--effort","high"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re effort eq","argv":["resolve-execution","gsd-executor","--effort=high"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re effort before","argv":["resolve-execution","--effort","high","gsd-executor"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re fast true","argv":["resolve-execution","gsd-executor","--fast-mode","true"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re fast eq false","argv":["resolve-execution","gsd-executor","--fast-mode=false"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re attempt sp","argv":["resolve-execution","gsd-executor","--attempt","1"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re attempt eq","argv":["resolve-execution","gsd-executor","--attempt=2"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re fc sp","argv":["resolve-execution","gsd-executor","--failure-class","quota-exceeded"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,escalation,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re fc eq","argv":["resolve-execution","gsd-executor","--failure-class=unknown-failure"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,escalation,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re host","argv":["resolve-execution","gsd-executor","--host","claude"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_argv,effort_argv_string,effort_argv_value,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,effort_surface,fast_mode,fast_mode_supported,host,model,profile"}},
  {"id":"re combo","argv":["resolve-execution","gsd-executor","--effort=low","--attempt","1","--host","codex"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_argv,effort_argv_string,effort_argv_value,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,effort_surface,fast_mode,fast_mode_supported,host,model,profile"}},
  {"id":"re effort missing","argv":["resolve-execution","gsd-executor","--effort"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re effort flagval","argv":["resolve-execution","gsd-executor","--effort","--host","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re attempt bad","argv":["resolve-execution","gsd-executor","--attempt","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re attempt neg","argv":["resolve-execution","gsd-executor","--attempt=-1"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re fc bad","argv":["resolve-execution","gsd-executor","--failure-class","bogus"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re none","argv":["resolve-execution"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re two","argv":["resolve-execution","gsd-executor","gsd-planner"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop point","argv":["loop","render-hooks","plan:pre"],"expect":{"exit":0,"reason":null,"shape":"keys:activeHooks,point,rendered"}},
  {"id":"loop cfg sp","argv":["loop","render-hooks","plan:pre","--config-dir","cfg"],"expect":{"exit":0,"reason":null,"shape":"keys:activeHooks,point,rendered"}},
  {"id":"loop cfg eq","argv":["loop","render-hooks","plan:pre","--config-dir=cfg"],"expect":{"exit":0,"reason":null,"shape":"keys:activeHooks,point,rendered"}},
  {"id":"loop cap sp","argv":["loop","render-hooks","plan:pre","--active-cap","tdd"],"expect":{"exit":0,"reason":null,"shape":"scalar:boolean"}},
  {"id":"loop cap eq","argv":["loop","render-hooks","plan:pre","--active-cap=tdd"],"expect":{"exit":0,"reason":null,"shape":"scalar:boolean"}},
  {"id":"loop rt sp","argv":["loop","render-hooks","plan:pre","--runtime","claude"],"expect":{"exit":0,"reason":null,"shape":"keys:activeHooks,point,rendered"}},
  {"id":"loop rt eq","argv":["loop","render-hooks","plan:pre","--runtime=claude"],"expect":{"exit":0,"reason":null,"shape":"keys:activeHooks,point,rendered"}},
  {"id":"loop fp sp","argv":["loop","render-hooks","plan:pre","--after-fingerprint","ph"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"loop fp eq","argv":["loop","render-hooks","plan:pre","--after-fingerprint=ph"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"loop cfg missing","argv":["loop","render-hooks","plan:pre","--config-dir"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop cfg eq empty","argv":["loop","render-hooks","plan:pre","--config-dir="],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop cap flagval","argv":["loop","render-hooks","plan:pre","--active-cap","--runtime","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop rt missing","argv":["loop","render-hooks","plan:pre","--runtime"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop fp missing","argv":["loop","render-hooks","plan:pre","--after-fingerprint"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop unknown sub","argv":["loop","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"effort sync","argv":["effort","sync"],"expect":{"exit":0,"reason":null,"shape":"keys:agents_dir,changes,dry_run,reason,skipped,synced"}},
  {"id":"effort apply","argv":["effort","sync","--apply","--config-dir","cfg","--runtime","claude"],"expect":{"exit":0,"reason":null,"shape":"keys:agents_dir,changes,dry_run,reason,skipped,synced"}},
  {"id":"effort dry","argv":["effort","sync","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:agents_dir,changes,dry_run,reason,skipped,synced"}},
  {"id":"effort cfg eq","argv":["effort","sync","--config-dir=cfg","--runtime=claude"],"expect":{"exit":0,"reason":null,"shape":"keys:agents_dir,changes,dry_run,reason,skipped,synced"}},
  {"id":"effort cfg missing","argv":["effort","sync","--config-dir"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"effort rt missing","argv":["effort","sync","--runtime","--apply"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"effort positional","argv":["effort","sync","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"effort unknown","argv":["effort","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"uc bare","argv":["update-context"],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc json","argv":["update-context","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc cfg sp","argv":["update-context","--config-dir","cfg","--runtime","claude"],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc cfg eq","argv":["update-context","--config-dir=cfg","--runtime=claude"],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc cfg missing","argv":["update-context","--config-dir"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"uc rt missing","argv":["update-context","--runtime","--json"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cp class","argv":["context-predicates","--class","META"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp class eq","argv":["context-predicates","--class=META"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp prefix","argv":["context-predicates","--prefix","RULESET.TESTS"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp prefix eq","argv":["context-predicates","--prefix=RULESET.TESTS"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp contains eq","argv":["context-predicates","--contains=--since"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp contains","argv":["context-predicates","--contains","since"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp anded","argv":["context-predicates","--class","META","--prefix","RULESET"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp none","argv":["context-predicates"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cp class missing","argv":["context-predicates","--class"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cp ws","argv":["context-predicates","--class","   "],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cp dup","argv":["context-predicates","--class","META","--class","NOPE"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp dup eq first wins","argv":["context-predicates","--class=A","--class==B"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates"}},
  {"id":"cp dup eq first rejected","argv":["context-predicates","--class==B","--class=A"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"pif bare","argv":["project-instruction-file"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":"AGENTS.md"}},
  {"id":"pif pos","argv":["project-instruction-file","claude"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":".claude/CLAUDE.md"}},
  {"id":"pif sp","argv":["project-instruction-file","--runtime","claude"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":".claude/CLAUDE.md"}},
  {"id":"pif eq","argv":["project-instruction-file","--runtime=claude"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":".claude/CLAUDE.md"}},
  {"id":"pif flag wins","argv":["project-instruction-file","codex","--runtime","claude"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":".claude/CLAUDE.md"}},
  {"id":"pif bare flag","argv":["project-instruction-file","--runtime"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":"AGENTS.md"}},
  {"id":"pif bare flag pos","argv":["project-instruction-file","claude","--runtime"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":".claude/CLAUDE.md"}},
  {"id":"pif eq empty pos","argv":["project-instruction-file","--runtime=","claude"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":".claude/CLAUDE.md"}},
  {"id":"pif retired","argv":["project-instruction-file","--runtime","windsurf"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":"AGENTS.md"}},
  {"id":"rdi none","argv":["record-dispatch-isolation","--isolation","none"],"expect":{"exit":0,"reason":null,"shape":"keys:path,recorded"}},
  {"id":"rdi hf eq","argv":["record-dispatch-isolation","--isolation","harness-worktree","--harness-flag=--worktree"],"expect":{"exit":0,"reason":null,"shape":"keys:path,recorded"}},
  {"id":"rdi hf sp","argv":["record-dispatch-isolation","--isolation","orchestrator-worktree","--harness-flag","x","--phase","1","--plan","01"],"expect":{"exit":0,"reason":null,"shape":"keys:path,recorded"}},
  {"id":"rdi missing","argv":["record-dispatch-isolation"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rdi bad","argv":["record-dispatch-isolation","--isolation","bogus"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rdi flagval","argv":["record-dispatch-isolation","--isolation","--phase","1"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"commit msg files","argv":["commit","msg one","--files","a.txt","b.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"msg one\n\nA\ta.txt\nA\tb.txt"}},
  {"id":"commit multiword msg","argv":["commit","multi","word","msg","--files","a.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"multi word msg\n\nA\ta.txt"}},
  {"id":"commit list amend run","argv":["commit","first","--files","a.txt","--no-verify","b.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"first\n\nA\ta.txt\nA\tb.txt"}},
  {"id":"commit repeated files","argv":["commit","rep","--files","a.txt","--files","b.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"rep\n\nA\ta.txt\nA\tb.txt"}},
  {"id":"commit flag mid","argv":["commit","x","--no-verify","y","--files","a.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"x y\n\nA\ta.txt"}},
  {"id":"commit no msg","argv":["commit","--files","a.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"commit bare","argv":["commit"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"cts files","argv":["commit-to-subrepo","msg","--files","a.txt","b.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"cts no files","argv":["commit-to-subrepo","msg"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"cts bare","argv":["commit-to-subrepo"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"prs full","argv":["pr-subrepo","msg","--repo","r","--branch","b"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"prs no msg","argv":["pr-subrepo","--repo","r"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"prs bare","argv":["pr-subrepo"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"prs flags first","argv":["pr-subrepo","--branch","b","--repo","r"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"ms complete dry","argv":["milestone","complete","v1.0","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:accomplishments,dry_run,name,stats,version,would_archive,would_update"}},
  {"id":"ms complete name","argv":["milestone","complete","v1.0","--name","My","Big","Release","--dry-run"],"expect":{"exit":0,"reason":null,"shape":"keys:accomplishments,dry_run,name,stats,version,would_archive,would_update"}},
  {"id":"ms complete name last","argv":["milestone","complete","v1.0","--dry-run","--name","My","Big","Release"],"expect":{"exit":0,"reason":null,"shape":"keys:accomplishments,dry_run,name,stats,version,would_archive,would_update"}},
  {"id":"ms complete noarch","argv":["milestone","complete","v1.0","--dry-run","--no-archive-phases","--force","--archive-quick"],"expect":{"exit":0,"reason":null,"shape":"keys:accomplishments,dry_run,name,stats,version,would_archive,would_update"}},
  {"id":"ms complete relmap","argv":["milestone","complete","v1.0","--dry-run","--release-map","rm.json"],"files":{"rm.json":"[]"},"expect":{"exit":0,"reason":null,"shape":"keys:accomplishments,dry_run,name,stats,version,would_archive,would_update"}},
  {"id":"ms complete relmap missing","argv":["milestone","complete","v1.0","--release-map"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"ms complete relmap flagval","argv":["milestone","complete","v1.0","--release-map","--dry-run"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"ms complete noconfirm","argv":["milestone","complete","v1.0"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"ms complete none","argv":["milestone","complete"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"ms release-tags","argv":["milestone","release-tags"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"ms none","argv":["milestone"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"scaffold phase-dir","argv":["scaffold","phase-dir","--phase","2","--name","Multi","Word","Name"],"exists":[".planning/phases/02-multi-word-name"],"expect":{"exit":0,"reason":null,"shape":"keys:created,directory,path","exists":[".planning/phases/02-multi-word-name"]}},
  {"id":"scaffold name first","argv":["scaffold","phase-dir","--name","Multi","Word","--phase","3"],"exists":[".planning/phases/03-multi-word"],"expect":{"exit":0,"reason":null,"shape":"keys:created,directory,path","exists":[".planning/phases/03-multi-word"]}},
  {"id":"scaffold bare","argv":["scaffold"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"scaffold unknown type","argv":["scaffold","bogus"],"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"rl sections","argv":["review-lane","sections","--selected","codex,gemini"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":"codex Codex"}},
  {"id":"rl sections default","argv":["review-lane","sections"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"rl flags","argv":["review-lane","flags"],"expect":{"exit":0,"reason":null,"shape":"text"}},
  {"id":"rl plan","argv":["review-lane","plan","--selected","codex","--run-dir","rd","--repo-root","."],"expect":{"exit":0,"reason":null,"shape":"array"}},
  {"id":"rl avail","argv":["review-lane","availability","--selected","codex"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"rl efa","argv":["review-lane","explicit-from-argv","--","--codex","--agy"],"expect":{"exit":0,"reason":null,"shape":"text","stdout":"antigravity,codex"}},
  {"id":"rl efa none","argv":["review-lane","explicit-from-argv"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"rl efa flags before","argv":["review-lane","explicit-from-argv","--selected","codex","--","--gemini"],"expect":{"exit":0,"reason":null,"shape":"empty","stdout":""}},
  {"id":"rl efa dashed value","argv":["review-lane","explicit-from-argv","--","--bogus","--run-dir","x"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"rl dispatch","argv":["review-lane","dispatch-step","--explicit","codex","--depth","standard","--base-sha","abc","--cap-id","c","--point","p"],"expect":{"exit":0,"reason":null,"shape":"keys:dispatched,ok,reason,results"}},
  {"id":"rl dispatch bare","argv":["review-lane","dispatch-step"],"expect":{"exit":0,"reason":null,"shape":"keys:dispatched,ok,reason,results"}},
  {"id":"rl invoke noslug","argv":["review-lane","invoke"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --slug"}},
  {"id":"rl invoke unknown slug","argv":["review-lane","invoke","--slug","nope"],"expect":{"exit":0,"reason":null,"shape":"keys:detail,ok,reason,slug"}},
  {"id":"rl invoke explicit","argv":["review-lane","invoke","--slug","nope","--explicit","--as","x","--model","m","--agent","a","--prompt-file","p.md"],"expect":{"exit":0,"reason":null,"shape":"keys:detail,ok,reason,slug"}},
  {"id":"rl bogus","argv":["review-lane","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"rl none","argv":["review-lane"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"as bare","argv":["agent-skills","gsd-executor"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"as json after","argv":["agent-skills","gsd-executor","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:agent_payload_variant,agent_type,block,configured,degraded,reason,skills_count,source,value,warnings"}},
  {"id":"as json before","argv":["agent-skills","--json","gsd-executor"],"expect":{"exit":0,"reason":null,"shape":"keys:agent_payload_variant,agent_type,block,configured,degraded,reason,skills_count,source,value,warnings"}},
  {"id":"as so","argv":["agent-skills","gsd-executor","--skills-only"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"as so before","argv":["agent-skills","--skills-only","gsd-executor"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"as both","argv":["agent-skills","--json","--skills-only","gsd-executor"],"expect":{"exit":0,"reason":null,"shape":"keys:agent_payload_variant,agent_type,block,configured,degraded,reason,skills_count,source,value,warnings"}},
  {"id":"as both after","argv":["agent-skills","gsd-executor","--skills-only","--json"],"expect":{"exit":0,"reason":null,"shape":"keys:agent_payload_variant,agent_type,block,configured,degraded,reason,skills_count,source,value,warnings"}},
  {"id":"as none","argv":["agent-skills"],"expect":{"exit":0,"reason":null,"shape":"scalar:string"}},
  {"id":"as none json","argv":["agent-skills","--json"],"expect":{"exit":0,"reason":null,"shape":"scalar:string"}},
  {"id":"as extra pos","argv":["agent-skills","gsd-executor","extra"],"expect":{"exit":0,"reason":null,"shape":"empty"}},
  {"id":"qta task","argv":["quick-tasks-append","--task","do the thing"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings"}},
  {"id":"qta pos","argv":["quick-tasks-append","do the thing"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings"}},
  {"id":"qta all","argv":["quick-tasks-append","--task","x","--quick-id","260101-abc","--slug","sl","--status","Verified"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings"}},
  {"id":"qta dir","argv":["quick-tasks-append","--task","x","--directory","dd"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings"}},
  {"id":"qta none","argv":["quick-tasks-append"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"qta no state","argv":["quick-tasks-append","--task","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"qta two pos","argv":["quick-tasks-append","a","b"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings"}},
  {"id":"pb ok","argv":["prompt-budget","--budget","100000","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"exists":["out.md","out.json"],"expect":{"exit":0,"reason":null,"shape":"empty","exists":["out.md","out.json"]}},
  {"id":"pb two plans","argv":["prompt-budget","--budget","100000","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json","--plan-file","p2.md"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"exists":["out.md","out.json"],"expect":{"exit":0,"reason":null,"shape":"empty","exists":["out.md","out.json"]}},
  {"id":"pb optional","argv":["prompt-budget","--budget","100000","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json","--safety-margin-pct","5","--project-md-head-lines","2","--project-file","proj.md","--context-file","proj.md","--research-file","proj.md","--requirements-file","proj.md"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"exists":["out.md","out.json"],"expect":{"exit":0,"reason":null,"shape":"empty","exists":["out.md","out.json"]}},
  {"id":"pb no budget","argv":["prompt-budget","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --budget"}},
  {"id":"pb bad budget","argv":["prompt-budget","--budget","zero","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":null,"shape":"empty"}},
  {"id":"pb no plan","argv":["prompt-budget","--budget","10","--instructions-file","instr.md","--roadmap-file","road.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --plan-file"}},
  {"id":"pb no instr","argv":["prompt-budget","--budget","10","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --instructions-file"}},
  {"id":"pb no out","argv":["prompt-budget","--budget","10","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","p1.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --output-prompt"}},
  {"id":"pb missing file","argv":["prompt-budget","--budget","10","--instructions-file","nope.md","--roadmap-file","road.md","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":null,"shape":"empty"}},
  {"id":"pb plan flagval","argv":["prompt-budget","--budget","10","--instructions-file","instr.md","--roadmap-file","road.md","--plan-file","--output-prompt","out.md","--output-metadata","out.json"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n","p1.md":"plan one\n","p2.md":"plan two\n","proj.md":"a\nb\nc\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --plan-file"}},
  {"id":"dcf nomanifest","argv":["detect-custom-files","--config-dir","cfg"],"files":{"cfg/x.txt":"x"},"expect":{"exit":0,"reason":null,"shape":"keys:custom_count,custom_files,manifest_found"}},
  {"id":"dcf missing","argv":["detect-custom-files"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"dcf nodir","argv":["detect-custom-files","--config-dir","nope"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"dcf flagval","argv":["detect-custom-files","--config-dir","--bogus"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rcf nomanifest","argv":["restore-custom-files","--config-dir","cfg"],"files":{"cfg/x.txt":"x"},"expect":{"exit":0,"reason":null,"shape":"keys:applied,backup_dir,backup_found,eligible_count,entries,manifest_found,restored_count,skipped_count,warning_count"}},
  {"id":"rcf apply","argv":["restore-custom-files","--config-dir","cfg","--apply"],"files":{"cfg/x.txt":"x"},"expect":{"exit":0,"reason":null,"shape":"keys:applied,backup_dir,backup_found,eligible_count,entries,manifest_found,restored_count,skipped_count,warning_count"}},
  {"id":"rcf apply first","argv":["restore-custom-files","--apply","--config-dir","cfg"],"files":{"cfg/x.txt":"x"},"expect":{"exit":0,"reason":null,"shape":"keys:applied,backup_dir,backup_found,eligible_count,entries,manifest_found,restored_count,skipped_count,warning_count"}},
  {"id":"rcf last wins ok","argv":["restore-custom-files","--config-dir","nope","--config-dir","cfg"],"files":{"cfg/x.txt":"x"},"expect":{"exit":0,"reason":null,"shape":"keys:applied,backup_dir,backup_found,eligible_count,entries,manifest_found,restored_count,skipped_count,warning_count"}},
  {"id":"rcf last wins bad","argv":["restore-custom-files","--config-dir","cfg","--config-dir","nope"],"files":{"cfg/x.txt":"x"},"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rcf missing","argv":["restore-custom-files"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rcf blank","argv":["restore-custom-files","--config-dir"," "],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cc provider","argv":["classify-confidence","--provider","official"],"expect":{"exit":0,"reason":null,"shape":"keys:confidence,ecosystem,legitimacyVerdict,package,provider,verified"}},
  {"id":"cc verified","argv":["classify-confidence","--provider","official","--verified"],"expect":{"exit":0,"reason":null,"shape":"keys:confidence,ecosystem,legitimacyVerdict,package,provider,verified"}},
  {"id":"cc flags order","argv":["classify-confidence","--verified","--provider","official"],"expect":{"exit":0,"reason":null,"shape":"keys:confidence,ecosystem,legitimacyVerdict,package,provider,verified"}},
  {"id":"cc none","argv":["classify-confidence"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cc provider flagval","argv":["classify-confidence","--provider","--verified"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cc pkg noeco","argv":["classify-confidence","--provider","x","--package","left-pad"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cc pkg badeco","argv":["classify-confidence","--provider","x","--package","left-pad","--ecosystem","bogus"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"cc eco only","argv":["classify-confidence","--provider","x","--ecosystem","npm"],"expect":{"exit":0,"reason":null,"shape":"keys:confidence,ecosystem,legitimacyVerdict,package,provider,verified"}},
  {"id":"pl none","argv":["package-legitimacy"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"pl unknown sub","argv":["package-legitimacy","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"pl noeco","argv":["package-legitimacy","check","left-pad"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"pl badeco","argv":["package-legitimacy","check","--ecosystem","bogus","x"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"pl nopkg","argv":["package-legitimacy","check","--ecosystem","npm"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"pl unknown flag","argv":["package-legitimacy","check","--ecosystem","npm","--bogus","pkg"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"pl eco flagval","argv":["package-legitimacy","check","--ecosystem","--bogus"],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"srv no scope","argv":["select-revert-commits","--range","HEAD~1..HEAD"],"git":true,"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"srv no range","argv":["select-revert-commits","--phase","1"],"git":true,"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"srv both","argv":["select-revert-commits","--phase","1","--plan","1-1","--range","HEAD"],"git":true,"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"fm get","argv":["frontmatter","get","f.md","--field","a"],"files":{"f.md":"---\na: 1\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:a"}},
  {"id":"fm set","argv":["frontmatter","set","f.md","--field","a","--value","2"],"files":{"f.md":"---\na: 1\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:field,updated,value"}},
  {"id":"fm merge","argv":["frontmatter","merge","f.md","--data","{\"b\":2}"],"files":{"f.md":"---\na: 1\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:fields,merged"}},
  {"id":"fm validate","argv":["frontmatter","validate","f.md","--schema","plan"],"files":{"f.md":"---\na: 1\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:invalidValue,missing,present,schema,valid"}},
  {"id":"uat render","argv":["uat","render-checkpoint","--file","u.md"],"files":{"u.md":"---\nstatus: testing\n---\n# UAT\n"},"expect":{"exit":1,"reason":"unknown","shape":"empty"}},
  {"id":"uat complete","argv":["uat","complete-session","u.md","--message","m"],"files":{"u.md":"---\nstatus: testing\n---\n# UAT\n"},"expect":{"exit":0,"reason":null,"shape":"keys:changed,committed,reason,status"}},
  {"id":"uat classify","argv":["uat","classify-coverage","--summary","s.md"],"files":{"s.md":"---\nphase: 01\n---\n# S\n"},"expect":{"exit":0,"reason":null,"shape":"keys:all_auto_covered,auto_passed,errors,missing_block,mode,present,summary_file,total"}},
  {"id":"uat bogus","argv":["uat","bogus"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty"}},
  {"id":"commit files removed","argv":["commit","rm","--files","a.txt","--files-removed","c.txt","d.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"pre":[["git","add","c.txt","d.txt"],["git","commit","-q","-m","seed"]],"remove":["c.txt","d.txt"],"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"rm\n\nA\ta.txt\nD\tc.txt\nD\td.txt"}},
  {"id":"commit removed first","argv":["commit","rm","--files-removed","c.txt","--files","a.txt","b.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"pre":[["git","add","c.txt","d.txt"],["git","commit","-q","-m","seed"]],"remove":["c.txt"],"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"rm\n\nA\ta.txt\nA\tb.txt\nD\tc.txt"}},
  {"id":"commit amend seeded","argv":["commit","am","--amend","--files","a.txt"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"pre":[["git","add","c.txt","d.txt"],["git","commit","-q","-m","seed"]],"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"seed\n\nA\ta.txt\nA\tc.txt\nA\td.txt"}},
  {"id":"commit amend after list","argv":["commit","am2","--files","a.txt","--amend"],"files":{"a.txt":"a\n","b.txt":"b\n","c.txt":"c\n","d.txt":"d\n"},"git":true,"pre":[["git","add","c.txt","d.txt"],["git","commit","-q","-m","seed"]],"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"seed\n\nA\ta.txt\nA\tc.txt\nA\td.txt"}},
  {"id":"scm all","argv":["stamp-codebase-map"],"files":{".planning/codebase/STACK.md":"# Stack\n",".planning/codebase/ARCHITECTURE.md":"# Arch\n",".planning/codebase/TESTING.md":"# Testing\n"},"git":true,"pre":[["git","add","."],["git","commit","-q","-m","seed"]],"expect":{"exit":0,"reason":null,"shape":"keys:commit,failed,reason,skipped,stamped,stamped_at"}},
  {"id":"scm files","argv":["stamp-codebase-map","--files","STACK.md,ARCHITECTURE.md"],"files":{".planning/codebase/STACK.md":"# Stack\n",".planning/codebase/ARCHITECTURE.md":"# Arch\n",".planning/codebase/TESTING.md":"# Testing\n"},"git":true,"pre":[["git","add","."],["git","commit","-q","-m","seed"]],"expect":{"exit":0,"reason":null,"shape":"keys:commit,failed,reason,skipped,stamped,stamped_at"}},
  {"id":"scm files spaced","argv":["stamp-codebase-map","--files"," STACK.md , TESTING.md "],"files":{".planning/codebase/STACK.md":"# Stack\n",".planning/codebase/ARCHITECTURE.md":"# Arch\n",".planning/codebase/TESTING.md":"# Testing\n"},"git":true,"pre":[["git","add","."],["git","commit","-q","-m","seed"]],"expect":{"exit":0,"reason":null,"shape":"keys:commit,failed,reason,skipped,stamped,stamped_at"}},
  {"id":"scm bare files","argv":["stamp-codebase-map","--files"],"files":{".planning/codebase/STACK.md":"# Stack\n",".planning/codebase/ARCHITECTURE.md":"# Arch\n",".planning/codebase/TESTING.md":"# Testing\n"},"git":true,"pre":[["git","add","."],["git","commit","-q","-m","seed"]],"expect":{"exit":0,"reason":null,"shape":"keys:commit,reason,skipped,stamped,stamped_at"}},
  {"id":"scm empty files","argv":["stamp-codebase-map","--files",""],"files":{".planning/codebase/STACK.md":"# Stack\n",".planning/codebase/ARCHITECTURE.md":"# Arch\n",".planning/codebase/TESTING.md":"# Testing\n"},"git":true,"pre":[["git","add","."],["git","commit","-q","-m","seed"]],"expect":{"exit":0,"reason":null,"shape":"keys:commit,reason,skipped,stamped,stamped_at"}},
  {"id":"scm files then flag","argv":["stamp-codebase-map","--files","--bogus"],"files":{".planning/codebase/STACK.md":"# Stack\n",".planning/codebase/ARCHITECTURE.md":"# Arch\n",".planning/codebase/TESTING.md":"# Testing\n"},"git":true,"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"scaffold ctx","argv":["scaffold","context","--phase","1"],"files":{".planning/phases/01-x/.keep":""},"exists":[".planning/phases/01-x/01-CONTEXT.md"],"expect":{"exit":0,"reason":null,"shape":"keys:created,path","exists":[".planning/phases/01-x/01-CONTEXT.md"]}},
  {"id":"scaffold ctx name","argv":["scaffold","context","--phase","1","--name","Two","Words"],"files":{".planning/phases/01-x/.keep":""},"exists":[".planning/phases/01-x/01-CONTEXT.md"],"expect":{"exit":0,"reason":null,"shape":"keys:created,path","exists":[".planning/phases/01-x/01-CONTEXT.md"]}},
  // Review fixes (#6087): empty and padded values, duplicate flags (the seam is first-wins), stray words and
  // trailing valueless flags, pinned on the behavior of the code before the migration where it was kept.
  {"id":"uc runtime empty","argv":["update-context","--runtime",""],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc runtime eq empty","argv":["update-context","--runtime="],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc cfg empty","argv":["update-context","--config-dir",""],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc cfg eq empty","argv":["update-context","--config-dir="],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"uc runtime dup","argv":["update-context","--runtime","claude","--runtime","codex"],"expect":{"exit":0,"reason":null,"shape":"keys:gsdDir,installedVersion,runtime,scope"}},
  {"id":"re effort empty","argv":["resolve-execution","gsd-executor","--effort",""],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re effort eq empty","argv":["resolve-execution","gsd-executor","--effort="],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re fast empty","argv":["resolve-execution","gsd-executor","--fast-mode",""],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re fast eq empty","argv":["resolve-execution","gsd-executor","--fast-mode="],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re host empty","argv":["resolve-execution","gsd-executor","--host",""],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile"}},
  {"id":"re attempt empty","argv":["resolve-execution","gsd-executor","--attempt",""],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re attempt eq empty","argv":["resolve-execution","gsd-executor","--attempt="],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re fc empty","argv":["resolve-execution","gsd-executor","--failure-class",""],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"re fc eq empty","argv":["resolve-execution","gsd-executor","--failure-class="],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"effort rt eq empty","argv":["effort","sync","--runtime="],"expect":{"exit":0,"reason":null,"shape":"keys:agents_dir,changes,dry_run,reason,skipped,synced"}},
  {"id":"effort cfg eq empty","argv":["effort","sync","--config-dir="],"expect":{"exit":0,"reason":null,"shape":"keys:agents_dir,changes,dry_run,reason,skipped,synced"}},
  {"id":"effort rt empty","argv":["effort","sync","--runtime",""],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"effort cfg empty","argv":["effort","sync","--config-dir",""],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop rt eq blank","argv":["loop","render-hooks","plan:pre","--runtime= "],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop cfg eq blank","argv":["loop","render-hooks","plan:pre","--config-dir=  "],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop cap eq blank","argv":["loop","render-hooks","plan:pre","--active-cap= "],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop fp eq blank","argv":["loop","render-hooks","plan:pre","--after-fingerprint= "],"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"loop fp eq padded","argv":["loop","render-hooks","plan:pre","--after-fingerprint= ph"],"expect":{"exit":1,"reason":"unknown","shape":"empty","message":"unreadable: ph ("}},
  {"id":"loop rt eq padded","argv":["loop","render-hooks","plan:pre","--runtime= claude"],"expect":{"exit":0,"reason":null,"shape":"keys:activeHooks,point,rendered"}},
  {"id":"prs stray word","argv":["pr-subrepo","msg","extra","--repo","r"],"git":true,"expect":{"exit":1,"reason":"usage","shape":"empty","message":"unexpected positional argument \"extra\""}},
  {"id":"prs stray word no msg","argv":["pr-subrepo","--repo","r","extra"],"git":true,"expect":{"exit":1,"reason":"usage","shape":"empty","message":"unexpected positional argument \"extra\""}},
  {"id":"rcf trailing bare","argv":["restore-custom-files","--config-dir","cfg","--config-dir"],"files":{"cfg/x.txt":"x"},"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rcf trailing flagval","argv":["restore-custom-files","--config-dir","cfg","--config-dir","--apply"],"files":{"cfg/x.txt":"x"},"expect":{"exit":1,"reason":"usage","shape":"empty"}},
  {"id":"rcf empty then good","argv":["restore-custom-files","--config-dir","","--config-dir","cfg"],"files":{"cfg/x.txt":"x"},"expect":{"exit":0,"reason":null,"shape":"keys:applied,backup_dir,backup_found,eligible_count,entries,manifest_found,restored_count,skipped_count,warning_count"}},
  {"id":"commit bare dashes in list","argv":["commit","dd","--files","a.txt","--","b.txt"],"git":true,"files":{"a.txt":"a\n","b.txt":"b\n"},"post":["git","log","--format=%s","--name-status","-1"],"expect":{"exit":0,"reason":null,"shape":"keys:committed,hash,reason","post":"dd\n\nA\ta.txt\nA\tb.txt"}},
  {"id":"re dup effort first wins","argv":["resolve-execution","gsd-executor","--effort","low","--effort","high"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile","json":{"effort":"low"}}},
  {"id":"re dup effort space then eq","argv":["resolve-execution","gsd-executor","--effort","low","--effort=high"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile","json":{"effort":"low"}}},
  {"id":"re dup effort eq then space","argv":["resolve-execution","gsd-executor","--effort=high","--effort","low"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile","json":{"effort":"high"}}},
  {"id":"loop dup fingerprint first wins","argv":["loop","render-hooks","plan:pre","--after-fingerprint","ph","--after-fingerprint=qq"],"expect":{"exit":1,"reason":"unknown","shape":"empty","message":"unreadable: ph ("}},
  {"id":"loop dup fingerprint eq first","argv":["loop","render-hooks","plan:pre","--after-fingerprint=qq","--after-fingerprint","ph"],"expect":{"exit":1,"reason":"unknown","shape":"empty","message":"unreadable: qq ("}},
  {"id":"rdi dup harness-flag space first","argv":["record-dispatch-isolation","--isolation","harness-worktree","--harness-flag","x","--harness-flag=--worktree"],"post":["node","-e","console.log(JSON.parse(require('fs').readFileSync('.gsd/dispatch-isolation-sentinel.json','utf8')).harness_flag)"],"expect":{"exit":0,"reason":null,"shape":"keys:path,recorded","post":"x"}},
  {"id":"rdi dup harness-flag eq first","argv":["record-dispatch-isolation","--isolation","harness-worktree","--harness-flag=--worktree","--harness-flag","x"],"post":["node","-e","console.log(JSON.parse(require('fs').readFileSync('.gsd/dispatch-isolation-sentinel.json','utf8')).harness_flag)"],"expect":{"exit":0,"reason":null,"shape":"keys:path,recorded","post":"--worktree"}},
  {"id":"qta leading flag then word","argv":["quick-tasks-append","--status","ok","desc words"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings","contains":{"row":"desc words"},"excludes":{"row":"--status"}}},
  {"id":"qta leading flag only","argv":["quick-tasks-append","--status","ok"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"requires --task"}},
  {"id":"qta task flag wins over word","argv":["quick-tasks-append","word","--task","flagged"],"files":{".planning/STATE.md":"# Project State\n\n## Quick Tasks Completed\n\n| # | Description | Date | Commit | Directory |\n|---|-------------|------|--------|-----------|\n"},"expect":{"exit":0,"reason":null,"shape":"keys:ok,row,variant,warnings","contains":{"row":"flagged"}}},
  {"id":"fm get positional field","argv":["frontmatter","get","f.md","title"],"files":{"f.md":"---\ntitle: Hi\nstatus: complete\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:title","json":{"title":"Hi"}}},
  {"id":"fm get positional field via query","argv":["query","frontmatter.get","f.md","status"],"files":{"f.md":"---\ntitle: Hi\nstatus: complete\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:status","json":{"status":"complete"}}},
  {"id":"fm get field flag","argv":["frontmatter","get","f.md","--field","title"],"files":{"f.md":"---\ntitle: Hi\nstatus: complete\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:title","json":{"title":"Hi"}}},
  {"id":"fm get no field","argv":["frontmatter","get","f.md"],"files":{"f.md":"---\ntitle: Hi\nstatus: complete\n---\nbody\n"},"expect":{"exit":0,"reason":null,"shape":"keys:status,title"}},
  {"id":"fm get two positional fields","argv":["frontmatter","get","f.md","title","status"],"files":{"f.md":"---\ntitle: Hi\nstatus: complete\n---\nbody\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"unexpected positional argument \"status\""}},
  {"id":"fm get field flag and positional","argv":["frontmatter","get","f.md","--field","title","status"],"files":{"f.md":"---\ntitle: Hi\nstatus: complete\n---\nbody\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"unexpected positional argument \"status\""}},
  {"id":"re short flag","argv":["resolve-execution","gsd-executor","-x"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Unknown flag for resolve-execution: -x"}},
  {"id":"re unknown long flag","argv":["resolve-execution","gsd-executor","--bogus"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Unknown flag for resolve-execution: --bogus"}},
  {"id":"loop cap space blank passes untrimmed","argv":["loop","render-hooks","plan:pre","--active-cap","  "],"expect":{"exit":0,"reason":null,"shape":"scalar:boolean"}},
  {"id":"loop fp space padded stays padded","argv":["loop","render-hooks","plan:pre","--after-fingerprint"," x "],"expect":{"exit":1,"reason":"unknown","shape":"empty","message":"unreadable:  x  ("}},
  {"id":"loop fp eq padded is trimmed","argv":["loop","render-hooks","plan:pre","--after-fingerprint=  x "],"expect":{"exit":1,"reason":"unknown","shape":"empty","message":"unreadable: x ("}},
  {"id":"cp class space leading equals is a value","argv":["context-predicates","--class","=A"],"expect":{"exit":0,"reason":null,"shape":"keys:matched,predicates","json":{"matched":0}}},
  {"id":"cp class eq double equals","argv":["context-predicates","--class==A"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"context-predicates: --class requires a non-empty value"}},
  {"id":"cp prefix eq double equals","argv":["context-predicates","--prefix==A"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"context-predicates: --prefix requires a non-empty value"}},
  {"id":"cp class eq empty wording","argv":["context-predicates","--class="],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"context-predicates: --class requires a non-empty value"}},
  {"id":"cp class absent wording","argv":["context-predicates","--class"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"context-predicates: --class requires a non-empty value"}},
  {"id":"cp class eq blank wording","argv":["context-predicates","--class= "],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"context-predicates: --class requires a non-empty value"}},
  {"id":"cp class space blank wording","argv":["context-predicates","--class","  "],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"context-predicates: --class requires a non-empty value"}},
  {"id":"pb nothing reports budget first","argv":["prompt-budget"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --budget"}},
  {"id":"pb only plan reports budget first","argv":["prompt-budget","--plan-file","p1.md","--output-prompt","out.md","--output-metadata","out.json"],"files":{"p1.md":"plan one\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --budget"}},
  {"id":"pb budget only reports instructions next","argv":["prompt-budget","--budget","10"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --instructions-file"}},
  {"id":"pb budget instructions reports roadmap next","argv":["prompt-budget","--budget","10","--instructions-file","instr.md"],"files":{"instr.md":"instructions\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --roadmap-file"}},
  {"id":"pb budget instructions roadmap reports plan next","argv":["prompt-budget","--budget","10","--instructions-file","instr.md","--roadmap-file","road.md"],"files":{"instr.md":"instructions\n","road.md":"# Roadmap\n"},"expect":{"exit":1,"reason":"usage","shape":"empty","message":"missing required flag --plan-file"}},
  {"id":"re dup effort first wins high then low","argv":["resolve-execution","gsd-executor","--effort","high","--effort","low"],"expect":{"exit":0,"reason":null,"shape":"keys:effort,effort_clamp_reason,effort_clamped,effort_effective,effort_effective_source,effort_param,effort_propagation,effort_rendered,effort_requested,fast_mode,fast_mode_supported,model,profile","json":{"effort":"high"}}},
  {"id":"eval.score bare is a typed usage refusal that keeps exit 1","argv":["eval.score"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Usage: gsd-tools query eval.score"}},
  {"id":"eval.score covered above total is a typed usage refusal","argv":["eval.score","--covered","3","--total","2","--infra","ok,ok,ok,ok,ok"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Invalid eval.score domain"}},
  {"id":"eval.score bad infra token is a typed usage refusal","argv":["eval.score","--covered","1","--total","2","--infra","ok,ok,ok,ok,bad"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Invalid eval.score infra token: bad"}},
  {"id":"worktree cleanup-wave without a manifest is a typed usage refusal that keeps exit 2","argv":["worktree","cleanup-wave"],"expect":{"exit":2,"reason":"usage","shape":"empty","message":"Usage: worktree cleanup-wave --manifest"}},
  {"id":"claude-orchestration bare is a typed usage refusal","argv":["claude-orchestration"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Usage: gsd-tools claude-orchestration"}},
  {"id":"claude-orchestration unknown subcommand is sdk_unknown_command","argv":["claude-orchestration","zz-not-a-subcommand"],"expect":{"exit":1,"reason":"sdk_unknown_command","shape":"empty","message":"Usage: gsd-tools claude-orchestration"}},
  {"id":"review-scope bare is a typed usage refusal","argv":["review-scope"],"expect":{"exit":1,"reason":"usage","shape":"empty","message":"Usage: review-scope"}},
];

function runCommand(argv, cwd) {
  let r;
  if (argv[0] === 'git') r = runGit(argv.slice(1), { cwd, timeoutMs: GIT_TIMEOUT_MS });
  else if (argv[0] === 'node') r = runNode(argv.slice(1), { cwd, timeoutMs: GIT_TIMEOUT_MS });
  else throw new Error(`runCommand: unsupported command ${argv[0]}`);
  if (r.exitCode !== 0) throw new Error(`${argv.join(' ')}: ${r.summary}`);
  return r.stdout;
}

describe('gsd-tools host routers, batch 2: valid argv forms keep their behavior', () => {
  const saved = {};
  let scratchHome;
  before(() => {
    scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6087-locks-b2-home-'));
    for (const key of ['HOME', 'USERPROFILE', 'GSD_HOME', 'BRAVE_API_KEY']) saved[key] = process.env[key];
    process.env.HOME = scratchHome;
    process.env.USERPROFILE = scratchHome;
    process.env.GSD_HOME = scratchHome;
    process.env.BRAVE_API_KEY = '';
  });
  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(scratchHome);
  });

  for (const c of CASES_B2) {
    test(c.id, () => {
      const project = createTempProject();
      try {
        writeFiles(project, c.files ?? {});
        if (c.git) {
          runCommand(['git', 'init', '-q'], project);
          runCommand(['git', 'config', 'user.email', 'locks@example.invalid'], project);
          runCommand(['git', 'config', 'user.name', 'locks'], project);
        }
        for (const step of c.pre ?? []) runCommand(step, project);
        for (const file of c.remove ?? []) cleanup(path.join(project, file));
        const r = runTools(['--json-errors', ...c.argv], project);
        const body = lastJsonLine(r.stderr);
        const reason = body && body.ok === false ? body.reason : null;
        const actual = { exit: r.exitCode, reason, shape: shapeOf(r.stdout) };
        const { message, json, contains, excludes, ...expected } = c.expect;
        if (message !== undefined) {
          assert.ok(body && String(body.message).includes(message), `${c.id}: expected error to mention "${message}", got ${r.stderr.slice(0, 200)}`);
        }
        if (json !== undefined) {
          const parsed = JSON.parse(r.stdout);
          for (const [key, value] of Object.entries(json)) assert.deepEqual(parsed[key], value, `${c.id}: ${key}`);
        }
        if (contains !== undefined || excludes !== undefined) {
          const parsed = JSON.parse(r.stdout);
          for (const [key, value] of Object.entries(contains ?? {})) assert.ok(String(parsed[key]).includes(value), `${c.id}: ${key} should include ${value}: ${parsed[key]}`);
          for (const [key, value] of Object.entries(excludes ?? {})) assert.ok(!String(parsed[key]).includes(value), `${c.id}: ${key} should not include ${value}: ${parsed[key]}`);
        }
        if (c.expect.stdout !== undefined) actual.stdout = r.stdout.trim().replace(/\s+/g, ' ');
        if (c.post) actual.post = runCommand(c.post, project).trim();
        if (c.exists) actual.exists = c.exists.filter((f) => fs.existsSync(path.join(project, f)));
        assert.deepEqual(actual, expected, `${c.id}: stdout=${r.stdout.slice(0, 200)} stderr=${r.stderr.slice(0, 200)}`);
      } finally {
        cleanup(project);
      }
    });
  }
});

// ─── the ten core command families (#6088) ─────────────────────────────────
//
// Behavior locks for init, state, phase, phases, roadmap, verify, validate, verification,
// milestone and audit, which move onto the flag-declaration seam in #6088 (ADR-4909 D1, P1b of
// #6051). Each case pins the observable result of an argv form on the code as it stood BEFORE the
// migration: exit code, typed reason (--json-errors), message text, stdout fields and, for a verb
// that writes, the resulting files. The migration must leave every one of them unchanged.
//
// #6088 changed three expectations from the original lock: a flag-shaped value after --phase or
// --id is now reported as that unknown flag with reason `usage`, and `audit-open acknowledge`
// with only one flag is a `usage` error naming the missing one.
//
// A reason that becomes `usage` by design is not pinned: those cases pin the exit code and the
// message text only. Rejections of undeclared flags and stray words are covered by
// tests/cli-surface-parity.test.cjs and the failing tests beside these locks.

// ─── fixture ───────────────────────────────────────────────────────────────

const PHASES = ['alpha', 'beta', 'gamma', 'delta'];
const GAMMA = '.planning/phases/03-gamma';
const PLAN = `${GAMMA}/03-01-PLAN.md`;
const title = (name) => name[0].toUpperCase() + name.slice(1);

function planDoc(n, source = `src/a${n}.js`) {
  return [
    '---', `phase: 0${n}`, 'plan: 01', 'type: execute', 'wave: 1', 'depends_on: []',
    `files_modified: [${source}]`, 'autonomous: true', 'must_haves:', '  truths: [works]', '  artifacts:',
    `    - path: ${source}`, '      provides: a', '  key_links: []', '---', '',
    `<objective>Do ${n}</objective>`, '', '<tasks>', '<task type="auto">', '  <name>Task 1</name>',
    `  <files>${source}</files>`, '  <action>write it</action>', '  <verify>true</verify>',
    '  <done>done</done>', '</task>', '</tasks>', '',
  ].join('\n');
}

/** Phases 1-4: 1 and 3 executed and verified, 2 planned only, 4 empty. */
function baseFiles() {
  const files = {
    '.planning/config.json': '{}\n',
    '.planning/PROJECT.md': '# Project\n',
    '.planning/ROADMAP.md': [
      '# Roadmap', '', '## Roadmap v1.0: Core', '',
      ...PHASES.map((n, i) => `- [ ] **Phase ${i + 1}: ${title(n)}**`), '',
      ...PHASES.flatMap((n, i) => [`### Phase ${i + 1}: ${title(n)}`, '', `**Goal:** ship ${n}`, `**Plans:** ${i < 3 ? 1 : 0} plans`, '']),
    ].join('\n'),
    '.planning/STATE.md': [
      '---', 'gsd_state_version: 1.0', 'milestone: v1.0', 'milestone_name: Core', 'status: executing', '---',
      '# Project State', '', '## Current Position', '', 'Phase: 3 of 4 (Gamma)', 'Plan: 1 of 1',
      'Status: Executing Phase 3', 'Last activity: 2026-01-01 - started', 'Progress: [#####-----] 50%', '',
      '## Decisions', '', 'None yet.', '', '## Blockers', '', 'None.', '', '## Session', '', 'Last session: none', '',
    ].join('\n'),
  };
  PHASES.forEach((name, i) => {
    const n = i + 1;
    const dir = `.planning/phases/0${n}-${name}`;
    if (n === 4) {
      files[`${dir}/.gitkeep`] = '';
      return;
    }
    files[`${dir}/0${n}-01-PLAN.md`] = planDoc(n);
    files[`src/a${n}.js`] = `// ${n}\n`;
    if (n === 2) return;
    files[`${dir}/0${n}-01-SUMMARY.md`] = `---\nphase: 0${n}\nplan: 01\nprovides: [a]\nrequires: []\n---\n# Summary ${n}\n\nOne-liner: did ${n}\n`;
    files[`${dir}/0${n}-VERIFICATION.md`] = `---\nphase: 0${n}\nstatus: passed\n---\n# Verification\n`;
  });
  return files;
}

const git = (root, ...args) => runCommand(['git', ...args], root).trim();

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', message);
}

const env = { saved: {}, scratch: null, template: null };

function setUpSuite() {
  // `.native` expands a Windows 8.3 short name (RUNNER~1) to the spelling the CLI prints.
  env.scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6088-locks-')));
  const home = path.join(env.scratch, 'home');
  env.template = path.join(env.scratch, 'template');
  fs.mkdirSync(home);
  for (const key of ['HOME', 'USERPROFILE', 'GSD_HOME']) {
    env.saved[key] = process.env[key];
    process.env[key] = home;
  }
  writeFiles(env.template, baseFiles());
  git(env.template, 'init', '-q');
  // A commit starts a detached `git maintenance` run; its lock file vanishes under makeProject's copy.
  git(env.template, 'config', 'maintenance.auto', 'false');
  git(env.template, 'config', 'gc.auto', '0');
  git(env.template, 'config', 'user.email', 'locks@example.invalid');
  git(env.template, 'config', 'user.name', 'locks');
  commitAll(env.template, 'base');
}

function tearDownSuite() {
  for (const [key, value] of Object.entries(env.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanup(env.scratch);
}

let projects = 0;
function makeProject(files) {
  projects += 1;
  const root = path.join(env.scratch, `p${projects}`);
  fs.cpSync(env.template, root, { recursive: true });
  if (files) {
    writeFiles(root, files);
    commitAll(root, 'case files');
  }
  return root;
}

function run(root, argv) {
  const r = runTools(['--json-errors', ...argv], root);
  const body = lastJsonLine(r.stderr);
  return { ...r, body: body && body.ok === false ? body : null };
}

// ─── observers for writing verbs ───────────────────────────────────────────

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const list = (root, dir) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).sort() : []);

const OBSERVE = {
  /** `.planning/phases` directory names. */
  dirs: (root) => list(root, '.planning/phases'),
  /** Archived phase trees, one `<label>-phases/<dir>` per entry. */
  archived: (root) => list(root, '.planning/milestones').flatMap((m) => list(root, `.planning/milestones/${m}`).map((d) => `${m}/${d}`)),
  /** `### Phase` headings of the roadmap. */
  headings: (root) => read(root, '.planning/ROADMAP.md').split('\n').filter((l) => l.startsWith('### ')).map((l) => l.slice(4)),
  /** Checked-off roadmap entries. */
  checked: (root) => read(root, '.planning/ROADMAP.md').split('\n').flatMap((l) => (/^- \[x\] .*?(Phase \d+)/.exec(l) ?? []).slice(1)),
  /** STATE.md position lines. */
  position: (root) => read(root, '.planning/STATE.md').split('\n').filter((l) => /^(current_phase:|Phase:|Plan:|Status:)/.test(l)),
  /** True when nothing in the project changed. */
  clean: (root) => git(root, 'status', '--porcelain', '-uall') === '',
};

function pick(source, keys) {
  return Object.fromEntries(keys.map((k) => [k, source[k]]));
}

/**
 * `c.expect`: exit, and any of reason, message (substring of the error), text (exact stdout),
 * json (subset of the stdout object), after (OBSERVE name -> value), file (path -> substrings).
 */
function check(c) {
  const root = makeProject(c.files);
  try {
    for (const step of c.pre ?? []) {
      const s = run(root, step);
      assert.equal(s.exitCode, 0, `${c.id}: setup ${step.join(' ')}: ${s.stderr}`);
    }
    const head = git(root, 'rev-parse', 'HEAD');
    const argv = c.argv.map((a) => a.split('$HEAD').join(head).split('$ROOT').join(root));
    const r = run(root, argv);
    const { exit, reason, message, text, json, after: state, file } = c.expect;
    const context = `${c.id}: stdout=${r.stdout.slice(0, 300)} stderr=${r.stderr.slice(0, 300)}`;
    assert.equal(r.exitCode, exit, context);
    if (reason !== undefined) assert.equal(r.body?.reason, reason, context);
    if (message !== undefined) assert.ok(String(r.body?.message).includes(message), `${context}: expected message "${message}"`);
    if (text !== undefined) assert.equal(r.stdout, text, context);
    if (json !== undefined) assert.deepEqual(pick(JSON.parse(r.stdout), Object.keys(json)), json, context);
    for (const [name, value] of Object.entries(state ?? {})) assert.deepEqual(OBSERVE[name](root), value, `${context}: ${name}`);
    for (const [name, parts] of Object.entries(file ?? {})) {
      const content = read(root, name);
      for (const part of parts) assert.ok(content.includes(part), `${context}: ${name} lacks ${JSON.stringify(part)}:\n${content}`);
    }
  } finally {
    cleanup(root);
  }
}

function suite(name, cases) {
  describe(name, () => {
    before(setUpSuite);
    after(tearDownSuite);
    for (const c of cases) test(c.id, () => check(c));
  });
}

const ok = (more = {}) => ({ exit: 0, ...more });
const fail = (message, more = {}) => ({ exit: 1, message, ...more });
const lock = (id, argv, expect, more = {}) => ({ id, argv, expect, ...more });

// ─── rows 8, 9: init phase verbs ───────────────────────────────────────────

const PHASE_VERBS = {
  'execute-phase': { phase_found: true, phase_number: '03', plan_count: 1 },
  'plan-phase': { phase_found: true, phase_number: '03', plan_count: 1 },
  'verify-work': { phase_found: true, phase_number: '03' },
  'phase-op': { phase_found: true, phase_number: '03', plan_count: 1 },
  'code-review': { phase_found: true, phase_number: '03' },
  'review': { phase_number: '03' },
  'discuss-phase-assumptions': { phase_found: true, phase_number: '03', plan_count: 1 },
  'todos': { area_filter: '3' },
};
const PHASE_REQUIRED = '--phase requires a value: use --phase <N> (or the positional form <N>)';

describe('init phase verbs: the three ways to name the phase', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [verb, expected] of Object.entries(PHASE_VERBS)) {
    test(`init ${verb}: N, --phase N and --phase=N give the same result`, () => {
      const root = makeProject();
      try {
        const results = [['3'], ['--phase', '3'], ['--phase=3']].map((form) => {
          const r = run(root, ['init', verb, ...form]);
          assert.equal(r.exitCode, 0, r.stderr);
          const json = JSON.parse(r.stdout);
          delete json.timestamp; // init todos stamps each call
          return json;
        });
        assert.deepEqual(pick(results[0], Object.keys(expected)), expected);
        assert.deepEqual(results[1], results[0]);
        assert.deepEqual(results[2], results[0]);
      } finally {
        cleanup(root);
      }
    });
  }
});

suite('init phase verbs: a valueless --phase keeps its text', Object.keys(PHASE_VERBS).flatMap((verb) => [
  lock(`init ${verb} --phase`, ['init', verb, '--phase'], fail(PHASE_REQUIRED, { text: '' })),
  lock(`init ${verb} --phase=`, ['init', verb, '--phase='], fail(PHASE_REQUIRED, { text: '' })),
]));

suite('init execute-phase: --wave after the phase word', [['3', '--wave'], ['3', '--wave', '2']].map((form) =>
  lock(`init execute-phase ${form.join(' ')}`, ['init', 'execute-phase', ...form], ok({ json: { phase_number: '03', plan_count: 1 } }))));

// ─── rows 9, 10: phase complete / list-plans ───────────────────────────────

const PHASE_FORMS = [
  ['3'],
  ['--phase', '3'],
  ['--phase=3'],
  ['--phase', '3', '--phase', '3'],
  ['--phase=3', '--phase=3'],
  ['3', '3'],
  ['3', '--phase', '3'],
];
const COMPLETED = ok({
  json: { completed_phase: '3', phase_name: 'gamma', plans_executed: '1/1', roadmap_updated: true, state_updated: true },
  after: { checked: ['Phase 3'] },
});
const LISTED = ok({ json: { phase: '3', plan_count: 1, has_plans: true, plans: [PLAN] } });
const NEEDS_PHASE = 'phase number required (positional or --phase N)';

suite('phase complete and list-plans: phase forms', [
  ...PHASE_FORMS.flatMap((form) => [
    lock(`phase complete ${form.join(' ')}`, ['phase', 'complete', ...form], COMPLETED),
    lock(`phase list-plans ${form.join(' ')}`, ['phase', 'list-plans', ...form], LISTED),
  ]),
  ...['complete', 'list-plans'].flatMap((verb) => [
    lock(`phase ${verb} with no phase`, ['phase', verb], fail(NEEDS_PHASE, { after: { clean: true } })),
    lock(`phase ${verb} --phase`, ['phase', verb, '--phase'], fail('--phase requires a value', { after: { clean: true } })),
    lock(`phase ${verb} --phase --zz`, ['phase', verb, '--phase', '--zz'], fail(`phase ${verb} does not support --zz`, { reason: 'usage', after: { clean: true } })),
    lock(`phase ${verb} --phase=`, ['phase', verb, '--phase='], fail(NEEDS_PHASE, { after: { clean: true } })),
    lock(`phase ${verb} --zz`, ['phase', verb, '--zz'], fail(`phase ${verb} does not support --zz`, { after: { clean: true } })),
  ]),
]);

// ─── rows 11, 12: phase add / add-batch ────────────────────────────────────

const BASE_DIRS = ['01-alpha', '02-beta', '03-gamma', '04-delta'];
const BASE_HEADINGS = ['Phase 1: Alpha', 'Phase 2: Beta', 'Phase 3: Gamma', 'Phase 4: Delta'];
const UNTOUCHED = { clean: true };
const added = (...entries) => ({
  dirs: [...BASE_DIRS, ...entries.map(([dir]) => dir)],
  headings: [...BASE_HEADINGS, ...entries.map(([, heading]) => heading)],
});
const CUSTOM_IDS = { '.planning/config.json': '{"phase_naming":"custom"}\n' };

suite('phase add and add-batch', [
  lock('phase add joins words with one space', ['phase', 'add', 'new', 'big', 'thing'],
    ok({ json: { phase_number: 5, name: 'new big thing' }, after: added(['05-new-big-thing', 'Phase 5: new big thing']) })),
  lock('phase add --id on a sequential project', ['phase', 'add', 'new', '--id', 'CK-01', 'thing'],
    fail('phase_naming is not custom', { reason: 'phase_naming_not_custom', after: UNTOUCHED })),
  ...[
    ['first', ['--id', 'CK-01', 'new', 'thing'], 'CK-01'],
    ['middle', ['new', '--id', 'CK-01', 'thing'], 'CK-01'],
    ['last', ['new', 'thing', '--id', 'CK-01'], 'CK-01'],
    ['repeated, last wins', ['--id', 'AA-01', 'new', 'thing', '--id', 'BB-02'], 'BB-02'],
  ].map(([where, argv, id]) => lock(`phase add --id ${where}`, ['phase', 'add', ...argv],
    ok({ json: { phase_number: id, name: 'new thing' }, after: added([`${id}-new-thing`, `Phase ${id}: new thing`]) }), { files: CUSTOM_IDS })),
  lock('phase add --id without a value', ['phase', 'add', 'x', '--id'], fail('--id requires a value', { after: UNTOUCHED })),
  lock('phase add --id followed by a flag', ['phase', 'add', 'x', '--id', '--zz'], fail('phase add does not support --zz', { reason: 'usage', after: UNTOUCHED })),
  lock('phase add --zz', ['phase', 'add', '--zz'], fail('phase add does not support --zz', { after: UNTOUCHED })),
  lock('phase add with nothing', ['phase', 'add'], fail('description required for phase add', { after: UNTOUCHED })),

  lock('phase add-batch --descriptions JSON', ['phase', 'add-batch', '--descriptions', '["one two","three"]'],
    ok({ after: added(['05-one-two', 'Phase 5: one two'], ['06-three', 'Phase 6: three']) })),
  lock('phase add-batch words', ['phase', 'add-batch', 'one', 'two'],
    ok({ after: added(['05-one', 'Phase 5: one'], ['06-two', 'Phase 6: two']) })),
  ...[
    ['bad JSON', ['--descriptions', '{bad']],
    ['a non-array', ['--descriptions', '{"a":1}']],
    ['no value', ['--descriptions']],
  ].map(([what, argv]) => lock(`phase add-batch --descriptions with ${what}`, ['phase', 'add-batch', ...argv],
    fail('--descriptions must be a JSON array', { after: UNTOUCHED }))),
  lock('phase add-batch with nothing', ['phase', 'add-batch'], fail('descriptions array required', { after: UNTOUCHED })),
]);

// ─── rows 13, 14: phase insert / remove ────────────────────────────────────

const inserted = (number, name, slug) => ok({
  json: { phase_number: number, name },
  file: { '.planning/ROADMAP.md': [`### Phase ${number}: ${name} (INSERTED)`], [`.planning/phases/${number}-${slug}/.gitkeep`]: [] },
});
const SEEDED = { pre: [['phase', 'insert', '3', 'seed']] };
const REMOVED_FOUR = ok({
  json: { removed: '4', directory_deleted: '04-delta' },
  after: { dirs: BASE_DIRS.slice(0, 3), headings: BASE_HEADINGS.slice(0, 3) },
});
const REMOVED_THREE = ok({
  json: { removed: '3', directory_deleted: '03-gamma' },
  after: { dirs: ['01-alpha', '02-beta', '03-delta'], headings: ['Phase 1: Alpha', 'Phase 2: Beta', 'Phase 3: Delta'] },
});
const ONE_PHASE = 'phase remove accepts exactly one phase number';

suite('phase insert and remove', [
  lock('phase insert words', ['phase', 'insert', '3', 'some', 'words'], inserted('03.1', 'some words', 'some-words')),
  ...[
    ['last', ['3', 'some', 'words', '--sibling']],
    ['after the phase', ['3', '--sibling', 'some', 'words']],
    ['before the phase', ['--sibling', '3', 'some', 'words']],
  ].map(([where, argv]) => lock(`phase insert --sibling ${where}`, ['phase', 'insert', ...argv], inserted('03.1', 'some words', 'some-words'))),
  lock('phase insert after a decimal nests', ['phase', 'insert', '3.1', 'child', 'words'], inserted('03.1.1', 'child words', 'child-words'), SEEDED),
  lock('phase insert --sibling after a decimal joins its level', ['phase', 'insert', '3.1', 'sib', '--sibling'], inserted('03.2', 'sib', 'sib'), SEEDED),
  lock('phase insert --sibling first, after a decimal', ['phase', 'insert', '--sibling', '3.1', 'sib'], inserted('03.2', 'sib', 'sib'), SEEDED),
  lock('phase insert keeps --json inside one quoted token', ['phase', 'insert', '3', 'text with --json inside'],
    inserted('03.1', 'text with --json inside', 'text-with-json-inside')),
  lock('phase insert --dry-run', ['phase', 'insert', '3', 'text', '--dry-run'],
    fail('phase insert does not support --dry-run', { after: UNTOUCHED })),

  lock('phase remove N', ['phase', 'remove', '4'], REMOVED_FOUR),
  lock('phase remove --force N', ['phase', 'remove', '--force', '4'], REMOVED_FOUR),
  lock('phase remove N --force', ['phase', 'remove', '4', '--force'], REMOVED_FOUR),
  lock('phase remove of an executed phase', ['phase', 'remove', '3'], fail('Use --force to remove anyway', { after: UNTOUCHED })),
  lock('phase remove executed N --force', ['phase', 'remove', '3', '--force'], REMOVED_THREE),
  lock('phase remove --force executed N', ['phase', 'remove', '--force', '3'], REMOVED_THREE),
  lock('phase remove with no phase', ['phase', 'remove'], fail(ONE_PHASE, { after: UNTOUCHED })),
  lock('phase remove with two words', ['phase', 'remove', '4', '5'], fail(ONE_PHASE, { after: UNTOUCHED })),
  lock('phase remove --zz', ['phase', 'remove', '4', '--zz'], fail('phase remove does not support --zz', { after: UNTOUCHED })),
]);

// ─── row 15: uat-passed, mvp-mode, tdd-applicable, next-decimal ────────────

const uat = (requireVerification, uatOnly) => ({
  exit: 1,
  json: { phase: '3', passed: false, no_uat_artifacts: true, policy: { require_verification: requireVerification, uat_only: uatOnly } },
});
const mvp = (active, source) => ok({ json: { active, source, cli_flag_present: source === 'cli_flag' } });
const tdd = (applicable, source) => ok({ json: { applicable, source, plan_type: 'execute', cli_flag_present: source === 'cli_flag' } });

suite('phase uat-passed, mvp-mode, tdd-applicable, next-decimal', [
  lock('uat-passed N', ['phase', 'uat-passed', '3'], uat(false, false)),
  lock('uat-passed N --require-verification', ['phase', 'uat-passed', '3', '--require-verification'], uat(true, false)),
  lock('uat-passed --require-verification N', ['phase', 'uat-passed', '--require-verification', '3'], uat(true, false)),
  lock('uat-passed N --uat-only', ['phase', 'uat-passed', '3', '--uat-only'], uat(false, true)),
  lock('uat-passed both flags', ['phase', 'uat-passed', '3', '--uat-only', '--require-verification'],
    fail('--uat-only and --require-verification are mutually exclusive')),
  lock('uat-passed with no phase', ['phase', 'uat-passed'], fail('phase number required for phase uat-passed')),
  lock('uat-passed --zz', ['phase', 'uat-passed', '3', '--zz'], fail('phase uat-passed does not support --zz')),

  lock('mvp-mode N', ['phase', 'mvp-mode', '3'], mvp(false, 'none')),
  lock('mvp-mode N --cli-flag', ['phase', 'mvp-mode', '3', '--cli-flag'], mvp(true, 'cli_flag')),
  lock('mvp-mode --cli-flag N', ['phase', 'mvp-mode', '--cli-flag', '3'], mvp(true, 'cli_flag')),
  lock('mvp-mode with no phase', ['phase', 'mvp-mode'], fail('Usage: phase.mvp-mode <phase-number> [--cli-flag]', { reason: 'usage' })),

  lock('tdd-applicable F', ['phase', 'tdd-applicable', PLAN], tdd(false, 'none')),
  lock('tdd-applicable F --cli-flag', ['phase', 'tdd-applicable', PLAN, '--cli-flag'], tdd(true, 'cli_flag')),
  lock('tdd-applicable with a missing plan', ['phase', 'tdd-applicable', 'nope.md'], fail('Plan file not found: nope.md', { reason: 'phase_not_found' })),
  lock('tdd-applicable with no argument', ['phase', 'tdd-applicable'], fail('Usage: phase.tdd-applicable <plan-file> [--cli-flag]', { reason: 'usage' })),

  lock('next-decimal N', ['phase', 'next-decimal', '3'], ok({ json: { found: true, base_phase: '03', next: '03.1', existing: [] } })),
  lock('phase scaffold is refused', ['phase', 'scaffold'], fail('routed through the top-level scaffold command', { reason: 'sdk_unknown_command' })),
  lock('phases archive is refused', ['phases', 'archive'], fail('Unknown phases subcommand. Available: list, clear', { reason: 'sdk_unknown_command' })),
]);

// ─── row 16: state ─────────────────────────────────────────────────────────

const BAD_PLANS = 'Invalid --plans value. Expected a non-negative integer.';
const completePhase = ok({
  json: { phase: '3' },
  after: { position: ['current_phase: 3', 'Phase: 3 — COMPLETE', 'Plan: 1 of 1', 'Status: Phase 3 complete'] },
});

suite('state', [
  lock('patch --Field v pairs', ['state', 'patch', '--Status', 'Paused', '--Plan', '9 of 9'],
    ok({ file: { '.planning/STATE.md': ['Status: Paused', 'Plan: 9 of 9'] } })),
  lock('patch JSON object', ['state', 'patch', '{"Status":"Paused"}'], ok({ file: { '.planning/STATE.md': ['Status: Paused'] } })),
  lock('patch of an unknown field name', ['state', 'patch', '--zz', 'q'],
    ok({ json: { updated: [], failed: ['zz'] }, after: UNTOUCHED })),
  lock('update takes a flag-shaped value', ['state', 'update', 'Status', '--v'],
    ok({ json: { updated: true }, file: { '.planning/STATE.md': ['Status: --v'] } })),
  lock('get field', ['state', 'get', 'Status'], ok({ json: { Status: 'executing' } })),

  lock('prune', ['state', 'prune'], ok({ json: { pruned: false, reason: 'Only 3 phases — nothing to prune with --keep-recent 3' } })),
  lock('prune --keep-recent', ['state', 'prune', '--keep-recent', '1'], ok({ json: { pruned: false, keep_recent: 1, cutoff_phase: 2 } })),
  lock('prune --keep-recent 0 --dry-run', ['state', 'prune', '--keep-recent', '0', '--dry-run'],
    ok({ json: { dry_run: true, keep_recent: 0, cutoff_phase: 3 }, after: UNTOUCHED })),
  lock('prune --keep-recent x', ['state', 'prune', '--keep-recent', 'x'], fail('--keep-recent must be a whole number >= 0 (got "x")', { reason: 'usage' })),
  lock('prune --keep-recent -1', ['state', 'prune', '--keep-recent', '-1'], fail('--keep-recent must be a whole number >= 0 (got "-1")', { reason: 'usage' })),
  lock('prune --keep-recent without a value', ['state', 'prune', '--keep-recent'], fail('Missing value for --keep-recent', { reason: 'usage' })),
  lock('prune --keep-recent twice', ['state', 'prune', '--keep-recent', '1', '--keep-recent', '2'],
    fail('--keep-recent was given more than once', { reason: 'usage' })),

  lock('begin-phase', ['state', 'begin-phase', '--phase', '4', '--name', 'Delta', '--plans', '2'],
    ok({ json: { phase: '4', phase_name: 'Delta' }, after: { position: ['current_phase: 4', 'Phase: 4 (Delta) — EXECUTING', 'Plan: 1 of 2', 'Status: Executing Phase 4'] } })),
  lock('planned-phase', ['state', 'planned-phase', '--phase', '4', '--name', 'Delta', '--plans', '2'],
    ok({ json: { phase: '4', plan_count: 2 }, after: { position: ['current_phase: 4', 'Phase: 4 (Delta) — READY TO EXECUTE', 'Plan: 1 of 1', 'Status: Ready to execute'] } })),
  ...['begin-phase', 'planned-phase'].flatMap((verb) => [
    ...[['missing', ['--plans']], ['x', ['--plans', 'x']], ['-1', ['--plans', '-1']], ['empty', ['--plans', '']]].map(([what, plans]) =>
      lock(`${verb} --plans ${what}`, ['state', verb, '--phase', '4', ...plans], fail(BAD_PLANS, { reason: 'usage', after: UNTOUCHED }))),
    lock(`${verb} --plans twice`, ['state', verb, '--phase', '4', '--plans', '1', '--plans', '2'],
      fail('--plans given more than once', { reason: 'usage', after: UNTOUCHED })),
    lock(`${verb} --plans=N is not a form of --plans`, ['state', verb, '--phase', '4', '--plans=2'],
      fail('unknown flag "--plans=2"', { reason: 'usage', after: UNTOUCHED })),
  ]),

  lock('complete-phase --phase N', ['state', 'complete-phase', '--phase', '3'], completePhase),
  lock('complete-phase N', ['state', 'complete-phase', '3'], completePhase),
  lock('complete-phase takes the current phase', ['state', 'complete-phase'], completePhase),
]);

// ─── row 17: init quick ────────────────────────────────────────────────────

const quick = (description, slug) => ok({ json: { description, slug } });

suite('init quick', [
  lock('free text with an undeclared flag', ['init', 'quick', 'add', 'a', '--dry-run', 'option'], quick('add a --dry-run option', 'add-a-dry-run-option')),
  lock('declared flags are stripped from the text', ['init', 'quick', 'fix', '--discuss', 'the', '--zz', 'thing', '--full'], quick('fix the --zz thing', 'fix-the-zz-thing')),
  lock('flags on both sides of the text', ['init', 'quick', '--research', 'x', '--validate'], quick('x', 'x')),
  lock('no text', ['init', 'quick'], quick(null, null)),
  ...[['--resume', 'nope'], ['--resume=nope']].map((form) =>
    lock(`init quick ${form.join(' ')}`, ['init', 'quick', ...form], fail('No quick task found with slug: nope', { reason: 'quick_resume_not_found' }))),
  lock('--resume twice', ['init', 'quick', '--resume', 'a', '--resume', 'b'], fail('--resume given more than once', { reason: 'usage' })),
  lock('--resume with words', ['init', 'quick', '--resume', 'a', 'words'], fail('--resume takes no description', { reason: 'usage' })),
  lock('--resume without a value', ['init', 'quick', '--resume'], fail('Missing value for --resume', { reason: 'usage' })),
  lock('--resume= without a value', ['init', 'quick', '--resume='], fail('Missing value for --resume', { reason: 'usage' })),
]);

// ─── row 18: verification ──────────────────────────────────────────────────

const PLAN_INDEX = JSON.stringify({ plans: [{ id: '03-01', has_summary: true }], incomplete: [], runnable: [], waves: {} });
const summarized = (...argv) => ['verification', 'all-summarized', GAMMA, ...argv];
const decision = (value) => ok({ json: { decision: value } });
const fingerprint = (...argv) => ['verification', 'fingerprint', GAMMA, ...argv];
const COVERED = ok({ json: { covered_files: [PLAN, `${GAMMA}/03-01-SUMMARY.md`, 'src/a1.js', 'src/a2.js', 'src/a3.js'] } });
const SECURITY = `${GAMMA}/03-SECURITY.md`;
const AUDIT_FILES = { [SECURITY]: '# S\n\n## Audit\n\n| a |\n|---|\n' };

suite('verification', [
  lock('all-summarized', summarized('--plan-index', PLAN_INDEX), decision('update-roadmap')),
  lock('all-summarized --phase-marked empty is not marked', summarized('--plan-index', PLAN_INDEX, '--phase-marked', ''), decision('update-roadmap')),
  lock('all-summarized --phase-marked true', summarized('--plan-index', PLAN_INDEX, '--phase-marked', 'true'), decision('exit-unchanged')),
  lock('all-summarized repeated --phase-marked, last wins', summarized('--plan-index', PLAN_INDEX, '--phase-marked', 'true', '--phase-marked', 'false'), decision('update-roadmap')),
  lock('all-summarized repeated --plan-index, last wins', summarized('--plan-index', 'bad', '--plan-index', PLAN_INDEX), decision('update-roadmap')),
  lock('all-summarized --filter-active needs no plan index', summarized('--filter-active'), decision('exit-filtered')),
  lock('all-summarized without --plan-index', summarized(), fail('--plan-index is required unless --filter-active is given')),
  lock('all-summarized --phase-marked without a plan index', summarized('--phase-marked', 'true'), fail('--plan-index is required unless --filter-active is given')),
  lock('all-summarized --plan-index without a value', summarized('--plan-index'), fail('--plan-index needs a value')),
  lock('all-summarized --phase-marked without a value', summarized('--phase-marked'), fail('--phase-marked needs a value')),
  lock('all-summarized --plan-index bad JSON', summarized('--plan-index', 'bad'), fail('--plan-index is not valid phase-plan-index JSON')),

  lock('fingerprint words', fingerprint('src/a1.js', 'src/a2.js', 'src/a3.js'), COVERED),
  lock('fingerprint words, --files and --files=', fingerprint('src/a1.js', '--files', 'src/a2.js', '--files=src/a3.js'), COVERED),
  lock('fingerprint --files= list before a word', fingerprint('--files=src/a3.js,src/a1.js', 'src/a2.js'), COVERED),
  lock('fingerprint --files empty', fingerprint('--files', ''), fail('--files requires at least one path')),
  lock('fingerprint --files=,', fingerprint('--files=,'), fail('--files requires at least one path')),
  lock('fingerprint --files without a value', fingerprint('--files'), fail('--files requires a value')),
  lock('fingerprint with no files', fingerprint(), fail('at least one covered file required')),

  lock('status', ['verification', 'status', GAMMA], ok({ json: { status: 'passed' } })),
  lock('resolve-file', ['verification', 'resolve-file', GAMMA], ok()),
  lock('append-audit', ['verification', 'append-audit', SECURITY, '--heading', '## Audit', '--rows', '{"a":1}', '--date', '2026-01-02'],
    ok({ json: { appended: true }, file: { [SECURITY]: ['## ## Audit 2026-01-02', '| a | 1 |'] } }), { files: AUDIT_FILES }),
  lock('append-audit --rows not an object', ['verification', 'append-audit', SECURITY, '--heading', 'H', '--rows', '[]'],
    fail('--rows must be a JSON object', { after: UNTOUCHED }), { files: AUDIT_FILES }),
]);

// ─── row 19: validate, phases, roadmap, verify, audit, milestone ───────────

const context = (...argv) => ['validate', 'context', ...argv];
const HEALTHY = ok({ text: 'Context utilization: 1% (healthy)' });

suite('validate', [
  ...[[], ['--repair'], ['--backfill'], ['--repair', '--backfill']].map((flags) =>
    lock(`health ${flags.join(' ')}`, ['validate', 'health', ...flags], ok({ json: { status: 'degraded', repairable_count: 0 } }))),
  lock('context', context('--tokens-used', '1000', '--context-window', '200000'), HEALTHY),
  lock('context flags in the other order', context('--context-window', '200000', '--tokens-used', '1000'), HEALTHY),
  lock('context --json', context('--tokens-used', '150000', '--context-window', '200000', '--json'), ok({ json: { percent: 75, state: 'critical' } })),
  lock('context repeated flag, first wins', context('--tokens-used', '1', '--tokens-used', '150000', '--context-window', '200000'),
    ok({ text: 'Context utilization: 0% (healthy)' })),
  lock('context without --tokens-used', context('--context-window', '200000'), { exit: 1 }),
  lock('context without --context-window', context('--tokens-used', '1'), { exit: 1 }),
  lock('context with a non-number', context('--tokens-used', 'x', '--context-window', '200000'), fail('--tokens-used must be a non-negative integer')),
  lock('consistency', ['validate', 'consistency'], ok({ json: { passed: true, errors: [] } })),
  lock('agents', ['validate', 'agents'], ok({ json: { agents_found: true } })),
]);

const phasesList = (...argv) => ['phases', 'list', ...argv];
const clear = (...argv) => ['phases', 'clear', ...argv];
const ALL_DIRS = ok({ json: { directories: BASE_DIRS, count: 4 } });
const ALL_PLANS = ok({ json: { files: ['01-01-PLAN.md', '02-01-PLAN.md', '03-01-PLAN.md'], count: 3 } });
const cleared = (label) => ok({ json: { cleared: 4 }, after: { dirs: [], archived: BASE_DIRS.map((d) => `${label}-phases/${d}`) } });
const KEPT = { dirs: BASE_DIRS, archived: [] };
const VERSION_REQUIRED = '--archive-version requires a value';

suite('phases', [
  lock('list', phasesList(), ALL_DIRS),
  lock('list --include-archived', phasesList('--include-archived'), ALL_DIRS),
  lock('list --type without a value', phasesList('--type'), fail('--type requires a value', { reason: 'usage' })),
  lock('list --type with an empty value', phasesList('--type', ''), ALL_DIRS),
  lock('list --type plans', phasesList('--type', 'plans'), ALL_PLANS),
  lock('list --type twice, first wins', phasesList('--type', 'plans', '--type', 'summaries'), ALL_PLANS),
  lock('list --type summaries', phasesList('--type', 'summaries'), ok({ json: { files: ['01-01-SUMMARY.md', '03-01-SUMMARY.md'], count: 2 } })),
  lock('list --phase', phasesList('--phase', '3'), ok({ json: { directories: ['03-gamma'], count: 1 } })),
  lock('list --type plans --phase', phasesList('--type', 'plans', '--phase', '3'), ok({ json: { files: ['03-01-PLAN.md'], count: 1, phase_dir: 'gamma' } })),
  lock('list all three flags', phasesList('--phase', '3', '--type', 'plans', '--include-archived'), ok({ json: { files: ['03-01-PLAN.md'], count: 1 } })),

  lock('clear without --confirm', clear(), fail('Pass --confirm to proceed', { after: KEPT })),
  lock('clear --confirm', clear('--confirm'), cleared('v1.0')),
  lock('clear --confirm --force', clear('--confirm', '--force'), cleared('v1.0')),
  lock('clear --confirm --archive-version v', clear('--confirm', '--archive-version', 'v0.9'), cleared('v0.9')),
  lock('clear --archive-version v --confirm', clear('--archive-version', 'v0.9', '--confirm'), cleared('v0.9')),
  lock('clear --archive-version without a value', clear('--confirm', '--archive-version'), fail(VERSION_REQUIRED, { after: KEPT })),
  lock('clear --archive-version blank', clear('--confirm', '--archive-version', ''), fail(VERSION_REQUIRED, { after: KEPT })),
  lock('clear --archive-version followed by a flag', clear('--confirm', '--archive-version', '--force'), fail(VERSION_REQUIRED, { after: KEPT })),
  lock('clear --archive-version with a path', clear('--confirm', '--archive-version', '../x'), fail('is invalid', { after: KEPT })),
  lock('clear with uncommitted phase work', clear('--confirm'), fail('uncommitted change', { after: { archived: [] } }), { pre: [['phase', 'add', 'x']] }),
  lock('clear --force with uncommitted phase work', clear('--confirm', '--force'), ok({ json: { cleared: 5 }, after: { dirs: [] } }), { pre: [['phase', 'add', 'x']] }),
]);

const upgrade = (...argv) => ['roadmap', 'upgrade', ...argv];
const DRY_PLAN = ok({ json: { alreadyMigrated: false }, after: UNTOUCHED });
const APPLIED = ok({ after: { dirs: ['01-01-alpha', '01-02-beta', '01-03-gamma', '01-04-delta'] } });
const BAD_CONVENTION = 'Only --convention milestone-prefixed or bracket is supported';
const NO_PROJECT_CODE = 'Cannot migrate to the bracket convention without a project_code';

suite('roadmap', [
  lock('upgrade is a dry run', upgrade(), DRY_PLAN),
  lock('upgrade --convention v', upgrade('--convention', 'milestone-prefixed'), DRY_PLAN),
  lock('upgrade --convention=v', upgrade('--convention=milestone-prefixed'), DRY_PLAN),
  lock('upgrade --apply', upgrade('--apply'), APPLIED),
  lock('upgrade --apply --convention v', upgrade('--apply', '--convention', 'milestone-prefixed'), APPLIED),
  lock('upgrade --convention bracket', upgrade('--convention', 'bracket'), fail(NO_PROJECT_CODE, { after: UNTOUCHED })),
  lock('upgrade --convention=bracket --apply', upgrade('--convention=bracket', '--apply'), fail(NO_PROJECT_CODE, { after: UNTOUCHED })),
  lock('upgrade --convention unknown', upgrade('--convention', 'zz'), fail(BAD_CONVENTION, { after: UNTOUCHED })),
  lock('upgrade --convention= empty', upgrade('--convention='), fail(BAD_CONVENTION, { after: UNTOUCHED })),
  lock('upgrade --convention without a value', upgrade('--convention'), fail(BAD_CONVENTION, { after: UNTOUCHED })),

  lock('analyze', ['roadmap', 'analyze'], ok({ json: { milestones: [{ heading: 'Roadmap v1.0: Core', version: 'v1.0' }] } })),
  lock('milestone-scope', ['roadmap', 'milestone-scope'], ok({ json: { scope: 'complete', phases: ['1', '2', '3', '4'], phase_count: 4 } })),
  lock('get-phase N', ['roadmap', 'get-phase', '3'], ok({ json: { found: true, phase_number: '3', phase_name: 'Gamma' } })),
  lock('get-phase with no phase', ['roadmap', 'get-phase'], ok({ json: { found: false } })),
  lock('update-plan-progress N', ['roadmap', 'update-plan-progress', '3'], ok({ json: { updated: true, phase: '3', complete: true }, after: { checked: ['Phase 3'] } })),
  lock('annotate-dependencies N', ['roadmap', 'annotate-dependencies', '3'], ok({ json: { updated: false, phase: '3', waves: 1 } })),
  lock('validate', ['roadmap', 'validate'], ok({ json: { warnings: [] } })),
]);

const DRIFT_FILES = { [PLAN]: planDoc(3, 'prisma/schema.prisma'), 'prisma/schema.prisma': 'model A { id Int }\n' };
const drift = (skipped) => ok({ json: { block: !skipped, drift_detected: true, skipped } });
const structure = ok({ json: { valid: true, errors: [], task_count: 1 } });

suite('verify', [
  lock('schema-drift N', ['verify', 'schema-drift', '3'], drift(false), { files: DRIFT_FILES }),
  lock('schema-drift N --skip', ['verify', 'schema-drift', '3', '--skip'], drift(true), { files: DRIFT_FILES }),
  lock('schema-drift --skip N', ['verify', 'schema-drift', '--skip', '3'], drift(true), { files: DRIFT_FILES }),
  lock('plan-structure F', ['verify', 'plan-structure', PLAN], structure),
  lock('plan-structure F --replay', ['verify', 'plan-structure', PLAN, '--replay'], structure),
  lock('plan-structure --replay F', ['verify', 'plan-structure', '--replay', PLAN], structure),
  lock('commits one hash', ['verify', 'commits', '$HEAD'], ok({ json: { all_valid: true, total: 1 } })),
  lock('commits three hashes', ['verify', 'commits', '$HEAD', '$HEAD', 'deadbeef'], { exit: 1, json: { all_valid: false, invalid: ['deadbeef'], total: 3 } }),
  lock('references F', ['verify', 'references', PLAN], ok({ json: { valid: true, missing: [] } })),
  lock('phase-completeness N', ['verify', 'phase-completeness', '3'], ok({ json: { complete: true, plan_count: 1, summary_count: 1 } })),
  lock('artifacts F', ['verify', 'artifacts', PLAN], ok({ json: { all_passed: true, total: 1 } })),
  lock('key-links F', ['verify', 'key-links', PLAN], { exit: 66, json: { error: 'No must_haves.key_links found in frontmatter' } }),
  lock('codebase-drift', ['verify', 'codebase-drift'], ok({ json: { skipped: true, reason: 'no-structure-md' } })),
  lock('context-drift N', ['verify', 'context-drift', '3'], ok({ json: { skipped: true, reason: 'no-context-md' } })),
]);

const UAT = `${GAMMA}/03-UAT.md`;
const UAT_FILES = { [UAT]: '---\nstatus: testing\n---\n# UAT\n' };
const acknowledge = (...argv) => ['audit-open', 'acknowledge', ...argv];
const ACK = ['--category', 'uat_gaps', '--milestone', 'v1.0', '--phase', '03', '--file', '03-UAT.md', '--at', '2026-01-01'];
const ACKED = ok({ json: { acknowledged: true, category: 'uat_gaps' }, file: { [UAT]: ['audit_acknowledged:', 'milestone: v1.0', 'at: 2026-01-01'] } });

suite('audit and milestone', [
  lock('audit-uat', ['audit-uat'], ok({ json: { results: [] } })),
  lock('audit-open --json', ['audit-open', '--json'], ok({ json: { has_open_items: false } })),
  lock('audit-open acknowledge', acknowledge(...ACK), ACKED, { files: UAT_FILES }),
  lock('audit-open acknowledge repeated flag, first wins', acknowledge(...ACK, '--category', 'zz'), ACKED, { files: UAT_FILES }),
  lock('audit-open acknowledge without --category', acknowledge('--milestone', 'v1.0'), { exit: 1, after: UNTOUCHED }),
  lock('audit-open acknowledge without --milestone', acknowledge('--category', 'uat_gaps'), { exit: 1, after: UNTOUCHED }),
  lock('release-tags --map --dry-run', ['milestone', 'release-tags', '--map', 'map.json', '--dry-run'],
    { exit: 1, json: { ok: false, phase: 'preflight', created: [] } }, { files: { 'map.json': '[]\n' } }),
  lock('release-tags without --map', ['milestone', 'release-tags'], { exit: 1, reason: 'usage' }),
]);

// ─── row 27: global flags ──────────────────────────────────────────────────

const THREE = ['phase', 'list-plans', '3'];

suite('global flags before and after these verbs are stripped', [
  lock('--raw before', ['--raw', ...THREE], LISTED),
  lock('--raw between', ['phase', '--raw', 'list-plans', '3'], LISTED),
  lock('--raw after', [...THREE, '--raw'], LISTED),
  lock('--cwd before', ['--cwd', '$ROOT', ...THREE], LISTED),
  lock('--cwd= between', ['phase', 'list-plans', '--cwd=$ROOT', '3'], LISTED),
  lock('--pick before', ['--pick', 'plan_count', ...THREE], ok({ text: '1' })),
  lock('--pick after', [...THREE, '--pick', 'plan_count'], ok({ text: '1' })),
  lock('--pick before the phase word', ['roadmap', 'get-phase', '--pick', 'phase_name', '3'], ok({ text: 'Gamma' })),
  lock('--ws before', ['--ws', 'w1', ...THREE], ok({ json: { phase: '3', plan_count: 0 } })),
  lock('--ws after', [...THREE, '--ws', 'w1'], ok({ json: { phase: '3', plan_count: 0 } })),
  lock('--default after', ['state', 'get', 'Status', '--default', 'zz'], ok({ json: { Status: 'executing' } })),
  lock('--raw before the field word', ['state', 'get', '--raw', 'Status'], ok({ text: 'executing' })),
  lock('--raw before the file word', ['verify', 'references', '--raw', PLAN], ok({ text: 'valid' })),
  lock('--cwd before the phase word', ['init', 'execute-phase', '--cwd', '$ROOT', '3'], ok({ json: { phase_number: '03' } })),
]);

// ─── rows 3-7: what the migration changes ──────────────────────────────────

// These cases fail until the families read their flags from the registry.
const refusedAs = (message) => ({ exit: 1, reason: 'usage', message, after: UNTOUCHED });
const unknownFlag = refusedAs('unknown flag "--zz"');
const strayWord = refusedAs('unexpected positional argument "zzword"');

suite('#6088 an undeclared flag in an owned word slot', [
  ['init', 'phase-op', '--zz'],
  ['init', 'todos', '--zz'],
  ['verify', 'references', '--zz'],
  ['roadmap', 'get-phase', '--zz'],
  ['state', 'get', '--zz'],
  ['milestone', 'complete', '--zz'],
  ['milestone', 'complete', '--zz', '--confirm'],
  ['milestone', 'archive-quick', '--zz'],
].map((argv) => lock(argv.join(' '), argv, unknownFlag)));

suite('#6088 init todos names areas, not phases, when two differ', [
  lock('init todos ui --phase db', ['init', 'todos', 'ui', '--phase', 'db'], refusedAs('two different areas given')),
]);

suite('#6088 a stray word past the owned ones', [
  ['roadmap', 'analyze', 'zzword'],
  ['validate', 'agents', 'zzword'],
  ['state', 'load', 'zzword'],
  ['init', 'resume', 'zzword'],
].map((argv) => lock(argv.join(' '), argv, strayWord)));

suite('#6088 a writing verb refuses ignored input and writes nothing', [
  lock('phase insert with a bare --json', ['phase', 'insert', '3', 'text', '--json'], refusedAs('phase insert does not support --json')),
  lock('phase add-batch with --zz', ['phase', 'add-batch', 'one', '--zz'], refusedAs('--zz')),
  lock('phase add-batch with a word beside --descriptions', ['phase', 'add-batch', '--descriptions', '["one"]', 'zzword'], refusedAs('zzword')),
  lock('phases clear --confirm --zz', ['phases', 'clear', '--confirm', '--zz'], refusedAs('--zz')),
]);

suite('#6088 two different phases in one call', [
  ['phase', 'complete', '3', '4'],
  ['phase', 'complete', '3', '--phase', '4'],
  ['state', 'complete-phase', '3', '--phase', '4'],
].map((argv) => lock(argv.join(' '), argv, { exit: 1, reason: 'usage', after: UNTOUCHED })));

suite('#6088 init execute-phase reads the phase after a flag', [['--tdd', '3'], ['--wave', '2', '3']].map((form) =>
  lock(`init execute-phase ${form.join(' ')}`, ['init', 'execute-phase', ...form], ok({ json: { phase_number: '03', plan_count: 1 } }))));

suite('#6088 a rejected call keeps its text and carries reason usage', [
  ...Object.keys(PHASE_VERBS).flatMap((verb) => ['--phase', '--phase='].map((form) =>
    lock(`init ${verb} ${form}`, ['init', verb, form], refusedAs(PHASE_REQUIRED)))),
  ...[
    ['add', []], ['remove', ['4']], ['complete', []], ['uat-passed', ['3']], ['list-plans', []],
  ].map(([verb, words]) => lock(`phase ${verb} --zz`, ['phase', verb, ...words, '--zz'], refusedAs(`phase ${verb} does not support --zz`))),
  lock('phase insert --dry-run', ['phase', 'insert', '3', 'text', '--dry-run'], refusedAs('phase insert does not support --dry-run')),
]);

suite('audit-open acknowledge without both flags it needs', [
  ...['slug s', 'seed-id s', 'filename f.md', 'dir d', 'phase 03', 'file 03-UAT.md', 'archived-milestone v0.9', 'text t', 'at 2026-01-01']
    .map((f) => [f, 'category']),
  ['category uat_gaps', 'milestone'],
  ['milestone v1.0', 'category'],
].map(([f, missing]) => lock(`audit-open acknowledge --${f}`, ['audit-open', 'acknowledge', ...`--${f}`.split(' ')],
  refusedAs(`missing required flag --${missing} <value>`))));

// ─── review findings of the migration ──────────────────────────────────────

const usage = (message) => ({ exit: 1, reason: 'usage', message, after: { clean: true } });

suite('#6088 two different custom ids are two phases', [
  lock('phase complete 2FA 2FB', ['phase', 'complete', '2FA', '2FB'], usage('two different phases')),
]);

suite('#6088 a repeated flag of a writing verb is refused, not dropped', [
  lock('phases clear two --archive-version',
    ['phases', 'clear', '--confirm', '--archive-version', 'v1.0', '--archive-version', 'v2.0'],
    usage('--archive-version given more than once')),
  lock('phase add-batch two --descriptions',
    ['phase', 'add-batch', '--descriptions', '["One"]', '--descriptions', '["Two"]'],
    usage('--descriptions given more than once')),
]);

suite('#6088 phase add-batch keeps refusing --id among the descriptions', [
  lock('phase add-batch --descriptions with --id', ['phase', 'add-batch', '--descriptions', '["--id","X"]'],
    { exit: 1, reason: 'phase_naming_not_custom', after: { clean: true } }),
]);

suite('#6088 the shipped plan-progress call takes the plan id and the status word', [
  lock('update-plan-progress N plan complete', ['roadmap', 'update-plan-progress', '3', '03-01', 'complete'],
    ok({ json: { updated: true, phase: '3', complete: true }, after: { checked: ['Phase 3'] } })),
]);

suite('#6088 one phase named twice is read, not refused', [
  lock('phases list --phase 3 --phase 03', ['phases', 'list', '--phase', '3', '--phase', '03'], ok({ json: { count: 1 } })),
  lock('add-roadmap-evolution --after 1 --after 01',
    ['state', 'add-roadmap-evolution', '--phase', '3', '--action', 'inserted', '--note', 'n', '--after', '1', '--after', '01'],
    ok({ json: { added: true } })),
  lock('audit-open acknowledge --phase 3 --phase 03',
    ['audit-open', 'acknowledge', '--category', 'uat_gaps', '--milestone', 'v1.0', '--phase', '3', '--phase', '03', '--file', 'nope.md'],
    { exit: 1, reason: 'unknown', message: 'file not found: nope.md', after: { clean: true } }),
]);

// Two flag values that differ are walked from the registry in cli-surface-parity.test.cjs.
suite('#6088 a phase word beside two --phase values that differ is refused', [
  lock('phase complete 4 --phase 3 --phase 4', ['phase', 'complete', '4', '--phase', '3', '--phase', '4'],
    usage('two different phases given')),
]);

suite('#6088 a stray word after run is refused', [
  lock('audit-open run extra', ['audit-open', 'run', 'extra'], usage('unexpected positional argument "extra"')),
  lock('audit-uat run extra', ['audit-uat', 'run', 'extra'], usage('unexpected positional argument "extra"')),
]);

suite('#6088 an empty --phase beside a phase word says the flag needs a value', [
  lock('phase complete 3 --phase=', ['phase', 'complete', '3', '--phase='], usage('--phase requires a value')),
]);

describe('#6088 the milestone version is read wherever the flags stand', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [name, flagFirst, versionFirst] of [
    ['archive-quick --dry-run', ['milestone', 'archive-quick', '--dry-run', 'v1.0'], ['milestone', 'archive-quick', 'v1.0', '--dry-run']],
    ['complete --dry-run', ['milestone', 'complete', '--dry-run', 'v1.0'], ['milestone', 'complete', 'v1.0', '--dry-run']],
  ]) {
    test(name, () => {
      const root = makeProject();
      try {
        const expected = run(root, versionFirst);
        const actual = run(root, flagFirst);
        assert.equal(expected.exitCode, 0, expected.stderr);
        assert.equal(actual.exitCode, 0, actual.stderr);
        assert.equal(actual.stdout, expected.stdout);
      } finally {
        cleanup(root);
      }
    });
  }
});

// ─── row 28: shipped call forms ────────────────────────────────────────────

// One argv per verb and per flag that shipped workflows, agents, commands, docs and tests pass
// (collected by scanning those trees), plus the flagless form of each verb. "roadmap get-phase
// --phase" is left out: only the JSON-errors reference shows it and the verb never read it.
const SHIPPED = [
  'audit-uat', 'audit-open', 'audit-open --json',
  'init autonomous --converge', 'init autonomous --cross-ai', 'init code-review 3 --fix',
  'init discuss-phase-assumptions 3 --auto', 'init onboard --fast', 'init onboard --text', 'init quick --resume s',
  'init update --next', 'init update --rc', 'init execute-phase 3 --validate', 'init execute-phase 3 --tdd',
  'init execute-phase 3 --wave 2', 'init plan-phase 3 --validate', 'init plan-phase 3 --tdd',
  'init plan-phase 3 --reviews', 'init plan-phase 3 --chunked', 'init plan-phase 3 --granularity coarse',
  'init plan-phase 3 --prd p.md', 'init plan-phase 3 --ingest i.md', 'init plan-phase 3 --research-phase 3',
  'init new-project --auto', 'init new-milestone --reset-phase-numbers', 'init progress --forensic',
  'init debug --diagnose', 'init quick-batch --research --validate',
  ...['new-project', 'new-milestone', 'onboard', 'quick', 'quick-batch', 'ingest-docs', 'resume', 'milestone-op',
    'map-codebase', 'progress', 'manager', 'complete-milestone', 'autonomous', 'docs-update', 'update', 'transition',
    'debug', 'new-workspace', 'list-workspaces', 'remove-workspace w'].map((v) => `init ${v}`),
  'milestone release-tags --map map.json', 'milestone release-tags --map map.json --dry-run',
  'milestone complete v1.0 --name Core --confirm', 'milestone complete v1.0 --no-archive-phases', 'milestone complete v1.0 --force',
  'milestone complete v1.0 --dry-run --release-map', 'milestone complete v1.0 --archive-quick',
  'milestone archive-quick v1.0 --dry-run', 'milestone next-step',
  'phase add x --id CK-01', 'phase insert 3 x --sibling', 'phase remove 4 --force',
  `phase tdd-applicable ${PLAN} --cli-flag`, 'phase uat-passed 3 --uat-only', 'phase uat-passed 3 --require-verification',
  'phases list --type plans', 'phases clear --confirm', 'phases clear --confirm --archive-version v1.0',
  'phases clear --confirm --force',
  'roadmap upgrade --convention milestone-prefixed', 'roadmap upgrade --apply',
  'state', 'state load', 'state json', 'state get', 'state advance-plan', 'state update-progress',
  'state record-metric --phase 3 --plan 1 --duration 5m --tasks 2 --files 3',
  'state add-blocker --text t', 'state add-blocker --text-file src/a1.js',
  'state add-decision --phase 3 --summary s --rationale r', 'state add-decision --summary-file src/a1.js --rationale-file src/a2.js',
  'state add-roadmap-evolution --phase 3 --action inserted --after 2 --note n --urgent',
  'state begin-phase --phase 3 --name Gamma --plans 1', 'state planned-phase --phase 3 --name Gamma --plans 1',
  'state complete-phase --phase 3', 'state milestone-switch --milestone v1.1 --name Next',
  'state patch --field1 v --field2 w', 'state patch --field f --value v',
  'state prune --keep-recent 1 --dry-run', 'state rebuild --dry-run', 'state rebuild --verbose',
  'state record-session --stopped-at here --resume-file f.md --session s1 --role r --role-id r1',
  'state resolve-blocker --text t', 'state session-resume --handoff h.md --session s1 --role r --role-id r1 --action keep --keep-handoff',
  'state sessions --role r --session s1 --role-id r1', 'state signal-waiting --type t --question q --options a,b',
  'state signal-resume', 'state sync --verify', 'state update Status --x', 'state update Status --json', 'state validate --strict',
  'validate context --tokens-used 1 --context-window 10 --json', 'validate health --repair',
  `verify plan-structure ${PLAN} --replay`, 'verify schema-drift 3 --skip',
  `verification all-summarized ${GAMMA} --filter-active`,
  `verification all-summarized ${GAMMA} --plan-index {} --phase-marked true`,
  `verification append-audit ${GAMMA}/03-SECURITY.md --heading H --rows {}`,
];

describe('shipped call forms are not usage rejections', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const form of SHIPPED) {
    test(form, () => {
      const root = makeProject({ 'map.json': '[]\n' });
      try {
        const r = run(root, form.split(' '));
        // A handler may still refuse for lack of state; the parser must not.
        assert.notEqual(r.body?.reason, 'usage', `${form}: ${r.stderr}`);
        assert.notEqual(r.body?.reason, 'sdk_unknown_command', `${form}: ${r.stderr}`);
        assert.doesNotMatch(String(r.body?.message ?? ''), /unknown flag|unexpected positional/i, form);
      } finally {
        cleanup(root);
      }
    });
  }
});

// ─── the orchestration and gate families (#6089) ───────────────────────────
//
// Behavior locks for quick-batch, claude-orchestration, refactor, graphify and check, which move
// onto the flag-declaration seam in #6089 (ADR-4909 D1, P1c of #6051). Each case pins the result on
// the code as it stood BEFORE the migration. Rows name the behavior table of the phase design.

const PHASE_CONTEXT = `${GAMMA}/03-CONTEXT.md`;
const CONTEXT_FILES = {
  [PHASE_CONTEXT]: '# C\n\n<decisions>\n## Implementation Decisions\n\n- **D-01:** use a thing\n</decisions>\n',
};
const BATCH_FILES = { '.planning/tasks.md': '- first task\n- second task\n' };
const ORCH_FILES = {
  '.planning/config.json': JSON.stringify({ claude_orchestration: { enabled: true, workflow_backend: true } }),
  'waves.json': JSON.stringify({ waves: [{ id: 'w1', plans: [{ id: 'p1', brief: 'do', files_modified: ['a.js'] }] }] }),
};
const REFACTOR_FILES = {
  '.planning/config.json': JSON.stringify({ refactor: { trigger_enabled: true, complexity_threshold: 1, threshold: 1 } }),
  'src/big.js': 'function big(a){ if(a){ if(a>1){ for(;;){ if(a&&a||a){ break; } } } } return a?1:2; }\n',
};
const EVALUATED = [['refactor', 'evaluate', '--phase', '3', '--since', 'HEAD~1']];
const GRAPH_FILES = {
  '.planning/config.json': JSON.stringify({ graphify: { enabled: true } }),
  '.planning/graphs/graph.json': JSON.stringify({ nodes: [{ id: 'a', label: 'auth term', type: 'x' }], edges: [], links: [] }),
};
const HOLDS = JSON.stringify({ kind: 'command-exit-zero', command: 'true' });

const qb = (id, argv, expect, more) => lock(`quick-batch ${id}`, ['quick-batch', ...argv], expect, more);
const ck = (id, argv, expect, more) => lock(`check ${id}`, ['check', ...argv], expect, more);
const usageText = (message, more = {}) => ({ exit: 1, reason: 'usage', message, after: UNTOUCHED, ...more });

const CLEANUP = ['cleanup-entry', '--worktree-path', '/tmp/w', '--branch', 'b', '--expected-base', 'abc'];
const cleanupEntry = (files_modified) => ok({
  json: { agent_id: null, worktree_path: '/tmp/w', branch: 'b', expected_base: 'abc', files_modified },
});

suite('#6089 row 3: quick-batch verbs give their results', [
  qb('create', ['create', '--file', 'tasks.md', '--base-revision', 'abc', '--options', '{"a":1}'],
    ok({ after: { clean: false } }), { files: BATCH_FILES }),
  qb('create --options that is an array', ['create', '--file', 'tasks.md', '--options', '[1]'],
    usageText('--options must be a JSON object, got an array'), { files: BATCH_FILES }),
  qb('effective-concurrency', ['effective-concurrency', '--jobs', 'auto', '--task-count', '4', '--capacity', '8', '--isolation', 'harness-worktree', '--mutating'],
    ok({ json: { concurrency: 8 } })),
  qb('effective-concurrency without --mutating', ['effective-concurrency', '--jobs', '2', '--task-count', '4', '--capacity', '8', '--isolation', 'none'],
    ok({ json: { concurrency: 2 } })),
  qb('effective-concurrency --capacity empty reads 0 (row 18)', ['effective-concurrency', '--jobs', '2', '--task-count', '4', '--capacity', ''],
    ok({ json: { concurrency: 0 } })),
  qb('merge-eligible', ['merge-eligible', '--wave-order', '["a","b"]', '--ready', '["b","a"]'], ok({ json: { mergeable: ['a', 'b'] } })),
  qb('spawn-plan', ['spawn-plan', '--eligible', '["a","b","c"]', '--capacity', '3', '--in-flight', '1', '--refused', '["c"]'],
    ok({ json: { spawn: ['a', 'b'], pending: ['c'] } })),
  qb('filter-executed', ['filter-executed', '--eligible', '["a","b"]', '--executed', '["a"]'],
    ok({ json: { spawnEligible: ['b'], alreadyExecuted: ['a'] } })),
  qb('verification-routing', ['verification-routing', '--status', 'gaps_found'], ok({ json: { action: 'fail' } })),
  qb('merge-routing', ['merge-routing', '--kind', 'merge_failed', '--detail', 'conflict'],
    ok({ json: { action: 'fail', failureReason: 'merge_failed: conflict', preserveWorktree: true } })),
  qb('cleanup-entry with every flag', ['cleanup-entry', '--agent-id', 'a1', '--worktree-path', '/tmp/w', '--branch', 'b', '--expected-base', 'abc',
    '--allowed-bases', '["abc"]', '--plan-content', '---\nfiles_modified: [a]\n---\nbody'],
    ok({ json: { agent_id: 'a1', files_modified: ['a'], declared_deletions: [], allowed_bases: ['abc'] } })),
]);

suite('#6089 rows 4, 5, 8: a plan text is taken whatever it looks like', [
  qb('--plan-content starting ---', [...CLEANUP, '--plan-content', '---\nfiles_modified: [a]\n---\nbody'], cleanupEntry(['a'])),
  qb('--plan-content that is --', [...CLEANUP, '--plan-content', '--'], cleanupEntry([])),
  qb('--plan-content that is a flag name of the verb', [...CLEANUP, '--plan-content', '--branch'], cleanupEntry([])),
  qb('--plan-content with = in a flag form', [...CLEANUP, '--plan-content', '--phase=1'], cleanupEntry([])),
  qb('--plan-content with newlines', [...CLEANUP, '--plan-content', 'a\nb\n'], cleanupEntry([])),
  qb('--plan-content empty', [...CLEANUP, '--plan-content', ''], cleanupEntry([])),
  qb('--detail that is a flag name', ['merge-routing', '--kind', 'merge_failed', '--detail', '--kind'],
    ok({ json: { failureReason: 'merge_failed: --kind' } })),
]);

suite('#6089 rows 6, 16, 41: quick-batch keeps its own refusals', [
  qb('--plan-content last', [...CLEANUP, '--plan-content'], usageText('Usage: gsd-tools quick-batch cleanup-entry')),
  qb('create without --file', ['create'], usageText('Usage: gsd-tools quick-batch create')),
  qb('update without --batch', ['update'], usageText('Usage: gsd-tools quick-batch update')),
  qb('update without --updates', ['update', '--batch', 'x'], usageText('--updates requires a JSON value')),
  qb('update with a bare --updates', ['update', '--batch', 'x', '--updates'], usageText('--updates requires a JSON value')),
  qb('update with an empty --updates', ['update', '--batch', 'x', '--updates', ''], usageText('--updates is not valid JSON')),
  qb('update with a bare --head-revision', ['update', '--batch', 'x', '--head-revision'], usageText('Usage: gsd-tools quick-batch update')),
  qb('update with --head-revision before a flag', ['update', '--batch', 'x', '--head-revision', '--updates', '[]'], usageText('Usage: gsd-tools quick-batch update')),
  qb('update of a missing batch', ['update', '--batch', 'zz', '--updates', '[]'], usageText('no BATCH.json found for batch zz')),
  qb('resume without --batch', ['resume'], usageText('Usage: gsd-tools quick-batch resume')),
  qb('resume of a missing batch', ['resume', '--batch', 'zz', '--current-base-revision', 'abc'], usageText('no BATCH.json found for batch zz')),
  qb('complete with nothing', ['complete'], usageText('Usage: gsd-tools quick-batch complete')),
  qb('complete of a missing batch', ['complete', '--batch', 'zz', '--quick-id', 'q', '--description', 'd', '--date', '2026-01-01', '--commit', 'abc', '--directory', 'dd'],
    usageText('no BATCH.json found for batch zz')),
  qb('effective-concurrency with nothing', ['effective-concurrency'], usageText('Usage: gsd-tools quick-batch effective-concurrency')),
  qb('merge-eligible with nothing', ['merge-eligible'], usageText('--wave-order requires a JSON value')),
  qb('spawn-plan with nothing', ['spawn-plan'], usageText('--eligible requires a JSON value')),
  qb('filter-executed with nothing', ['filter-executed'], usageText('--eligible requires a JSON value')),
  qb('verification-routing with nothing', ['verification-routing'], usageText('Usage: gsd-tools quick-batch verification-routing')),
  qb('merge-routing with nothing', ['merge-routing'], usageText('Usage: gsd-tools quick-batch merge-routing')),
  qb('unknown subcommand', ['bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown quick-batch subcommand' }),
  qb('no subcommand', [], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown quick-batch subcommand' }),
]);

const parsed = (jobs, validate, research) => ({ jobs, validate, research, resume: null });
const parseArgs = (id, argv, result) => qb(`parse-args ${id}`, ['parse-args', ...argv], ok({ json: result }));

suite('#6089 rows 9, 10, 13, 14: quick-batch parse-args', [
  parseArgs('--text', ['--text', '--jobs 2 --validate'], parsed(2, true, false)),
  parseArgs('-- tokens', ['--', '--jobs', '4', '--research'], parsed(4, false, true)),
  parseArgs('nothing', [], parsed('auto', false, false)),
  parseArgs('--text empty', ['--text', ''], parsed('auto', false, false)),
  parseArgs('--text --', ['--text', '--'], parsed('auto', false, false)),
]);

describe('#6089 row 9: parse-args --stdin reads stdin, and wins over --text', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [name, argv] of [['--stdin', ['--stdin']], ['--stdin --text', ['--stdin', '--text', '--jobs 9']]]) {
    test(name, () => {
      const root = makeProject();
      try {
        const r = runNode([TOOLS_PATH, 'quick-batch', 'parse-args', ...argv], { cwd: root, input: '--jobs 3 --research', timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
        assert.equal(r.exitCode, 0, r.summary);
        assert.deepEqual(JSON.parse(r.stdout), parsed(3, false, true));
      } finally {
        cleanup(root);
      }
    });
  }
});

describe('#6089 row 3: a batch goes through create, update, resume and complete', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('the four writing verbs', () => {
    const state = [
      '---', 'gsd_state_version: 1.0', 'milestone: v1.0', 'status: executing', '---', '# Project State', '',
      '### Quick Tasks Completed', '', '| # | Description | Date | Commit | Directory |', '|---|---|---|---|---|', '',
    ].join('\n');
    const root = makeProject({ ...BATCH_FILES, '.planning/STATE.md': state });
    try {
      const step = (argv) => {
        const r = run(root, ['quick-batch', ...argv]);
        assert.equal(r.exitCode, 0, `${argv[0]}: ${r.stderr}`);
        return JSON.parse(r.stdout);
      };
      const made = step(['create', '--file', 'tasks.md', '--base-revision', 'abc', '--options', '{"a":1}']);
      assert.deepEqual(pick(made.manifest, ['options', 'base_revision']), { options: { a: 1 }, base_revision: 'abc' });
      const batch = made.batchId;
      const [quickId] = made.manifest.items.map((i) => i.quick_id);
      const manifest = () => JSON.parse(read(root, `.planning/quick-batches/${batch}/BATCH.json`));
      step(['update', '--batch', batch, '--updates', JSON.stringify([{ quickId, dispatchedWorktree: 'w', dispatchedBranch: 'b', dispatchedBase: 'abc' }])]);
      assert.equal(manifest().items[0].dispatched_branch, 'b');
      step(['update', '--batch', batch, '--head-revision', 'def']);
      assert.equal(manifest().head_revision, 'def');
      step(['resume', '--batch', batch, '--current-base-revision', 'def']);
      step(['complete', '--batch', batch, '--quick-id', quickId, '--description', 'did it', '--date', '2026-01-01', '--commit', 'abc1234', '--directory', 'dd']);
      assert.equal(manifest().items[0].commit, 'abc1234');
    } finally {
      cleanup(root);
    }
  });
});

const co = (id, argv, expect, more) => lock(`claude-orchestration ${id}`, ['claude-orchestration', ...argv], expect, more);
const EMIT = ['emit-workflow', '--waves', 'waves.json', '--run-id', 'r1'];
const RESOLVE = ['resolve-wave-dispatch', '--waves', 'waves.json', '--run-id', 'r1', '--runtime', 'claude'];

suite('#6089 rows 3, 19, 20, 41: claude-orchestration', [
  co('detect-backend --no-nested-dispatch', ['detect-backend', '--runtime', 'claude', '--no-nested-dispatch'],
    ok({ json: { available: false, backend: 'inline', reason: 'workflow_tool_unavailable' } }), { files: ORCH_FILES }),
  co('detect-backend --agent-sdk-version is accepted and unused', ['detect-backend', '--runtime', 'claude', '--agent-sdk-version', '0.0.1'],
    ok({ json: { available: true, backend: 'workflow', reason: 'workflow_backend_active' } }), { files: ORCH_FILES }),
  co('emit-workflow with every flag', [...EMIT, '--phase-dir', GAMMA, '--budget', '500', '--executor-model', 'opus'],
    ok(), { files: ORCH_FILES }),
  co('resolve-wave-dispatch', [...RESOLVE, '--phase-dir', 'p', '--budget', '9', '--executor-model', 'opus'],
    ok({ json: { backend: 'workflow', reason: 'workflow_backend_active' } }), { files: ORCH_FILES }),
  co('emit-workflow without --waves', ['emit-workflow', '--run-id', 'r1'], { exit: 1, reason: 'unknown', message: 'emit-workflow requires --waves <path>' }),
  co('emit-workflow without --run-id', ['emit-workflow', '--waves', 'w'], { exit: 1, reason: 'unknown', message: 'emit-workflow requires --run-id <id>' }),
  co('resolve-wave-dispatch without --waves', ['resolve-wave-dispatch'], { exit: 1, reason: 'unknown', message: 'resolve-wave-dispatch requires --waves <path>' }),
  co('resolve-wave-dispatch without --run-id', ['resolve-wave-dispatch', '--waves', 'w'],
    { exit: 1, reason: 'unknown', message: 'resolve-wave-dispatch requires --run-id <id>' }),
  co('emit-workflow with a missing waves file', ['emit-workflow', '--waves', 'nope', '--run-id', 'r'],
    { exit: 1, reason: 'unknown', message: 'could not read/parse --waves file "nope"' }),
  co('no subcommand', [], { exit: 1, reason: 'usage', message: 'Usage: gsd-tools claude-orchestration' }),
  co('unknown subcommand', ['bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Usage: gsd-tools claude-orchestration' }),
]);

const rf = (id, argv, expect, more = {}) => lock(`refactor ${id}`, ['refactor', ...argv], expect, { files: REFACTOR_FILES, ...more });
const REFACTOR_DOC = `${GAMMA}/03-REFACTOR.md`;
const TRIGGERED = ok({ json: { verdict: 'triggered', phase: '03' } });
const BELOW = ok({ json: { verdict: 'below_threshold', phase: '03' } });
const badPhase = (value) => ({ exit: 1, reason: 'refactor_invalid_phase', message: `Invalid --phase value: "${value}". Usage: gsd-tools refactor` });

suite('#6089 rows 3, 24, 25: refactor on', [
  rf('evaluate', ['evaluate', '--phase', '3', '--since', 'HEAD~1'], TRIGGERED),
  rf('evaluate with = forms', ['evaluate', '--phase=3', '--since=HEAD~1'], TRIGGERED),
  rf('evaluate without --since', ['evaluate', '--phase', '3'], TRIGGERED),
  rf('evaluate, the last --since wins (found)', ['evaluate', '--phase', '3', '--since', 'HEAD', '--since', 'HEAD~1'], TRIGGERED),
  rf('evaluate, the last --since wins (nothing)', ['evaluate', '--phase', '3', '--since', 'HEAD~1', '--since', 'HEAD'], BELOW),
  rf('status', ['status'], ok(), { pre: EVALUATED }),
  rf('status --phase', ['status', '--phase', '3'], ok({ json: { found: true, phase: '03' } }), { pre: EVALUATED }),
  rf('status --phase=', ['status', '--phase=3'], ok({ json: { found: true, phase: '03' } }), { pre: EVALUATED }),
  rf('accept', ['accept', '--phase', '3'], ok({ json: { status: 'accepted', phase: '03' } }), { pre: EVALUATED }),
  rf('decline, the last --reason wins', ['decline', '--phase', '3', '--reason', 'first-zz', '--reason', 'last-yy'],
    ok({ json: { status: 'declined' }, file: { [REFACTOR_DOC]: ['reason: "last-yy"'] } }), { pre: EVALUATED }),
  rf('decline with = forms', ['decline', '--phase=3', '--reason=ok'],
    ok({ json: { status: 'declined' }, file: { [REFACTOR_DOC]: ['reason: "ok"'] } }), { pre: EVALUATED }),
]);

suite('#6089 rows 22, 23, 41: refactor keeps its reason codes', [
  rf('evaluate without --phase', ['evaluate'], { exit: 1, reason: 'refactor_usage', message: 'Usage: gsd-tools refactor evaluate' }),
  rf('accept without --phase', ['accept'], { exit: 1, reason: 'refactor_usage', message: 'Usage: gsd-tools refactor accept' }),
  rf('evaluate with a bare --phase', ['evaluate', '--phase'], badPhase('')),
  rf('evaluate with --phase before a flag', ['evaluate', '--phase', '--since', 'x'], badPhase('')),
  rf('status with an empty --phase', ['status', '--phase', ''], badPhase('')),
  rf('evaluate with a bad --phase', ['evaluate', '--phase', 'abc'], badPhase('abc')),
  rf('evaluate with --phase twice', ['evaluate', '--phase', '3', '--phase', '4'], badPhase('4')),
  rf('evaluate with --phase= twice', ['evaluate', '--phase=3', '--phase=4'], badPhase('4')),
  rf('decline without --reason', ['decline', '--phase', '3'], { exit: 1, reason: 'refactor_decline_reason_empty', message: '--reason "<text>"' }),
  rf('decline with a blank --reason', ['decline', '--phase', '3', '--reason', '  '], { exit: 1, reason: 'refactor_decline_reason_empty', message: '--reason "<text>"' }),
  lock('refactor unknown subcommand', ['refactor', 'bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown refactor subcommand' }),
]);

const DISABLED = ok({ json: { disabled: true }, after: UNTOUCHED });
suite('#6089 row 21: refactor off answers disabled for any argv', [
  ['evaluate', '--phase', '3'], ['status'], ['accept', '--phase', '3'], ['decline', '--phase', '3', '--reason', 'r'],
  ['evaluate', '--zz'], ['status', 'word'], ['decline', '--zz', 'word'],
].map((argv) => lock(`refactor ${argv.join(' ')} (off)`, ['refactor', ...argv], DISABLED)));

const gf = (id, argv, expect, more = {}) => lock(`graphify ${id}`, ['graphify', ...argv], expect, { files: GRAPH_FILES, ...more });
const QUERY_USAGE = 'Usage: gsd-tools graphify query <term>';
const BUDGET_USAGE = 'Usage: gsd-tools graphify query <term> [--budget <N>]';

suite('#6089 rows 3, 26, 29, 41: graphify', [
  gf('query', ['query', 'term'], ok({ json: { term: 'term', total_nodes: 1 } })),
  gf('query --budget after the term', ['query', 'term', '--budget', '5'], ok({ json: { term: 'term', total_nodes: 1, budget_met: false } })),
  gf('query with a single-dash budget', ['query', 'term', '--budget', '-1'], ok({ json: { term: 'term' } })),
  gf('status', ['status'], ok({ json: { exists: true, node_count: 1 } })),
  gf('diff', ['diff'], ok({ json: { no_baseline: true } })),
  gf('build', ['build'], ok()),
  gf('build snapshot', ['build', 'snapshot'], ok({ json: { saved: true, node_count: 1 } })),
  lock('graphify unknown subcommand', ['graphify', 'bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown graphify subcommand' }),
]);

suite('#6089 row 28: graphify query without a term or a usable budget, on and off', [
  ...[['on', GRAPH_FILES], ['off', undefined]].flatMap(([state, files]) => [
    lock(`graphify query (${state})`, ['graphify', 'query'], usageText(QUERY_USAGE), { files }),
    lock(`graphify query t --budget (${state})`, ['graphify', 'query', 't', '--budget'], usageText(BUDGET_USAGE), { files }),
    lock(`graphify query t --budget x (${state})`, ['graphify', 'query', 't', '--budget', 'x'], usageText(BUDGET_USAGE), { files }),
  ]),
  lock('graphify query (off)', ['graphify', 'query', 't'], ok({ json: { disabled: true } })),
]);

const BLOCKS_NOTHING = { block: false };

suite('#6089 row 3: check verbs give their results', [
  ck('auto-mode', ['auto-mode'], ok({ json: { active: false, source: 'none' } })),
  ck('decision-coverage-plan', ['decision-coverage-plan', GAMMA, PHASE_CONTEXT], ok({ json: { passed: false, total: 1, covered: 0 } }), { files: CONTEXT_FILES }),
  ck('decision-coverage-verify', ['decision-coverage-verify', GAMMA, PHASE_CONTEXT], ok({ json: { skipped: false, total: 1, honored: 0 } }), { files: CONTEXT_FILES }),
  ck('decision-format', ['decision-format', PHASE_CONTEXT], ok({ json: { passed: true, reason: 'format ok' } }), { files: CONTEXT_FILES }),
  ck('evaluation-scope', ['evaluation-scope', '--phase', '3'], ok({ json: { status: 'degraded', reason: 'no-task-commit-rows' } })),
  ck('evaluation-scope with every flag', ['evaluation-scope', '--plan', '03-01', '--commits-only', '--include-body', '--include-files', '--all-branches',
    '--max-commits', '5', '--ref', 'HEAD', '--since', 'HEAD', '--pathspec', 'src', '--pathspec', 'a', '--committed-since', '2020-01-01'],
    ok({ json: { status: 'resolved', reason: 'no-matching-commits' } })),
  ck('evaluation-scope --quick', ['evaluation-scope', '--quick', 'abc', '--milestone-bound'], ok({ json: { status: 'resolved' } })),
  ck('predicate holds', ['predicate', '--predicate', HOLDS, '--phase-dir', GAMMA, '--phase-number', '3', '--phase-req-ids', ''],
    ok({ json: BLOCKS_NOTHING })),
  ck('predicate blocks', ['predicate', '--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'false' })], ok({ json: { block: true } })),
  ck('prohibition-enforcement --json', ['prohibition-enforcement', '--json', JSON.stringify({ prohibition: { id: 'p' } })], ok({ json: { status: 'unverified' } })),
  ck('prohibition-enforcement file', ['prohibition-enforcement', 'req.json'], ok({ json: { status: 'unverified' } }),
    { files: { 'req.json': JSON.stringify({ prohibition: { id: 'p' } }) } }),
  ck('tdd-red-evidence', ['tdd-red-evidence', 'rec.json'], ok({ json: { block: true, verdict: 'INVALID_RED' } }), { files: { 'rec.json': '{}' } }),
  ck('tdd-review-checkpoint', ['tdd-review-checkpoint', '3'], ok({ json: { passed: true, tddPlans: 0 } })),
  ck('ui-plan-gate', ['ui-plan-gate', '3'], ok({ json: BLOCKS_NOTHING })),
  ck('ui-safety-gate', ['ui-safety-gate', '3'], ok({ json: BLOCKS_NOTHING })),
  ck('verify-command-paths', ['verify-command-paths', '3'], ok({ json: { status: 'ok' } })),
  ck('verify-command-paths --dir', ['verify-command-paths', '--dir', GAMMA], ok({ json: { status: 'ok' } })),
  ck('verify-failure-directions', ['verify-failure-directions', '3'], ok({ json: { status: 'ok' } })),
  ck('gap-analysis-plan-post', ['gap-analysis-plan-post', GAMMA, 'R1'], ok({ json: { passed: true } })),
  ck('api-coverage-verify-pre', ['api-coverage-verify-pre', '3'], ok({ json: { passed: true } })),
  ck('verify-schema-drift', ['verify-schema-drift', '3'], ok({ json: { drift_detected: false } })),
  ck('verify-codebase-drift', ['verify-codebase-drift'], ok({ json: { skipped: true, reason: 'no-structure-md' } })),
  ck('verify-context-drift', ['verify-context-drift', '3'], ok({ json: { skipped: true, reason: 'no-context-md' } })),
]);

suite('#6089 rows 6, 41: check keeps its own refusals', [
  ck('ui-plan-gate with no phase', ['ui-plan-gate'], { exit: 1, reason: 'sdk_missing_arg', message: 'ui-plan-gate requires a phase argument' }),
  ck('ui-safety-gate with no phase', ['ui-safety-gate'], { exit: 1, reason: 'sdk_missing_arg', message: 'ui-safety-gate requires a phase argument' }),
  ck('tdd-review-checkpoint with no phase', ['tdd-review-checkpoint'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a phase argument' }),
  ck('tdd-red-evidence with no path', ['tdd-red-evidence'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a record path' }),
  ck('gap-analysis-plan-post with no dir', ['gap-analysis-plan-post'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a phase-dir argument' }),
  ck('api-coverage-verify-pre with no phase', ['api-coverage-verify-pre'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a phase argument' }),
  ck('predicate with nothing', ['predicate'], { exit: 1, reason: 'sdk_missing_arg', message: 'predicate requires --predicate <json>' }),
  ck('predicate with bad JSON', ['predicate', '--predicate', 'bad'], { exit: 1, reason: 'usage', message: 'predicate --predicate value must be valid JSON' }),
  ck('prohibition-enforcement with nothing', ['prohibition-enforcement'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a JSON request' }),
  ck('verify-schema-drift with no phase', ['verify-schema-drift'], { exit: 1, reason: 'unknown', message: 'Usage: verify schema-drift <phase> [--skip]' }),
  ck('verify-context-drift with no phase', ['verify-context-drift'], { exit: 1, reason: 'unknown', message: 'Usage: verify context-drift <phase>' }),
  ck('decision-coverage-plan with nothing', ['decision-coverage-plan'], ok({ json: { reason: 'missing context path argument' } })),
  ck('decision-coverage-verify with nothing', ['decision-coverage-verify'], ok({ json: { reason: 'CONTEXT.md missing' } })),
  ck('decision-format with nothing', ['decision-format'], ok({ json: { reason: 'missing context path argument' } })),
  ck('verify-command-paths with nothing', ['verify-command-paths'], { exit: 69, text: undefined }),
  ck('verify-failure-directions with nothing', ['verify-failure-directions'], { exit: 69 }),
  ck('unknown subcommand', ['bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown check subcommand' }),
  lock('check with no subcommand', ['check'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown check subcommand' }),
]);

const contextIs = (argv, reason) => ck(argv.join(' '), ['decision-coverage-plan', ...argv],
  ok({ json: reason ? { reason } : { total: 1 } }), { files: CONTEXT_FILES });
const formatOk = (argv) => ck(argv.join(' '), ['decision-format', ...argv], ok({ json: { passed: true } }), { files: CONTEXT_FILES });

suite('#6089 rows 35, 36: --context and predicate flags, where they stand and how often', [
  contextIs([GAMMA, '--context', PHASE_CONTEXT]),
  contextIs(['--context', PHASE_CONTEXT, GAMMA]),
  contextIs([GAMMA, '--context', 'nope', '--context', PHASE_CONTEXT]),
  contextIs([GAMMA, PHASE_CONTEXT, '--context']),
  contextIs([GAMMA, PHASE_CONTEXT, '--context', ''], 'missing context path argument'),
  formatOk(['--context', PHASE_CONTEXT]),
  formatOk(['nope', '--context', 'nope', '--context', PHASE_CONTEXT]),
  formatOk([PHASE_CONTEXT, '--context']),
  ck('predicate, the last --predicate wins', ['predicate', '--predicate', 'bad', '--predicate', HOLDS], ok({ json: BLOCKS_NOTHING })),
  ck('predicate ignores a bare --phase-number', ['predicate', '--predicate', HOLDS, '--phase-number'], ok({ json: BLOCKS_NOTHING })),
  ck('predicate keeps an empty --phase-dir', ['predicate', '--predicate', HOLDS, '--phase-dir', ''], ok({ json: BLOCKS_NOTHING })),
]);

suite('#6089 row 37: verify-command-paths --dir forms', [
  ['--dir', 'nope', '--dir', GAMMA],
  ['3', '--dir', ''],
  ['3', '--dir'],
].map((argv) => ck(`verify-command-paths ${argv.join(' ')}`, ['verify-command-paths', ...argv], ok({ json: { status: 'ok' } }))));

suite('#6089 row 38: evaluation-scope keeps its prefix and texts', [
  ck('evaluation-scope unknown flag', ['evaluation-scope', '--zz'], usageText('check evaluation-scope: unknown argument: --zz')),
  ck('evaluation-scope missing value', ['evaluation-scope', '--phase'], usageText('check evaluation-scope: --phase requires a value')),
  ck('evaluation-scope stray word', ['evaluation-scope', '--phase', '3', 'x'], usageText('check evaluation-scope: ')),
  ck('evaluation-scope, the first --phase wins', ['evaluation-scope', '--phase', '1', '--phase', '3'], ok({ json: { unit: { kind: 'phase', phase: '1' } } })),
  ck('evaluation-scope empty --phase', ['evaluation-scope', '--phase', ''], { exit: 69, json: { reason: 'phase-dir-not-found' } }),
]);

suite('#6089 row 40: the drift verbs verify forwards', [
  lock('verify schema-drift --skip', ['verify', 'schema-drift', '3', '--skip'], ok({ json: { block: false } })),
  lock('verify schema-drift --skip --json', ['verify', 'schema-drift', '3', '--skip', '--json'], ok({ json: { block: false } })),
  lock('verify codebase-drift', ['verify', 'codebase-drift'], ok({ json: { skipped: true } })),
  lock('verify context-drift', ['verify', 'context-drift', '3'], ok({ json: { skipped: true } })),
]);

describe('#6089 row 34: dotted and hyphenated gate names give one result', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [dotted, hyphenated, argv] of [
    ['ui.plan-gate', 'ui-plan-gate', ['3']],
    ['tdd.review-checkpoint', 'tdd-review-checkpoint', ['3']],
    ['gap-analysis.plan-post', 'gap-analysis-plan-post', [GAMMA, 'R1']],
    ['api-coverage.verify-pre', 'api-coverage-verify-pre', ['3']],
    ['verify.schema-drift', 'verify-schema-drift', ['3']],
  ]) {
    test(dotted, () => {
      const root = makeProject();
      try {
        const results = [['check', dotted], ['check', hyphenated], [`check.${hyphenated}`]].map((verb) => {
          const r = run(root, [...verb, ...argv]);
          assert.equal(r.exitCode, 0, `${verb.join(' ')}: ${r.stderr}`);
          return r.stdout;
        });
        assert.equal(results[1], results[0]);
        assert.equal(results[2], results[0]);
      } finally {
        cleanup(root);
      }
    });
  }
});

// Rows 14 (matrix), 32, 33: the generic dispatch `check ${hook.check.query} <words>` names no
// verb, so the verbs come from the capability registry's gate hooks and the words from each
// workflow line that dispatches one. A line reaches the gates of its loop point only.
const LOOP_GATES = Object.entries(require('../gsd-core/bin/lib/capability-registry.cjs').byLoopPoint)
  .flatMap(([point, hooks]) => [...JSON.stringify(hooks).matchAll(/"check":\{"query":"([^"]+)"/g)].map((m) => [m[1], point]));
const HOOK_GATES = [...new Set(LOOP_GATES.map(([gate]) => gate))].sort();

const DISPATCH_POINTS = {
  'plan-pre-dispatch.md': 'plan:pre',
  'plan-post-gates.md': 'plan:post',
  'pre-execute-gate-hooks.md': 'execute:wave:pre',
  'wave-post-gate-hooks.md': 'execute:wave:post',
  'verify-phase-goal.md': 'execute:post',
  'verify-work.md': 'verify:pre',
  'ship.md': 'ship:pre',
};

/** Every dispatch line: the workflow file and the variable names of its words. */
function dispatchLines() {
  const root = path.join(__dirname, '..', 'gsd-core', 'workflows');
  const lines = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
    for (const [, words] of text.matchAll(/GATE_RESULT=\$\(gsd_run check "?\$\{hook(?:\.check\.|_check_)query\}"?((?: "\$\{\w+\}")+) --raw/g)) {
      lines.push({ file: entry.name, names: words.match(/\w+/g) });
    }
  }
  return lines;
}

const DISPATCH_VALUES = { PHASE_DIR: [GAMMA], PHASE_NUMBER: ['3'], PHASE_REQ_IDS: ['R1', ''] };
const GATE_RESULTS = {
  'api-coverage.verify-pre': { passed: true },
  'gap-analysis.plan-post': { passed: true },
  'tdd.review-checkpoint': { passed: true },
  'ui.plan-gate': { block: false },
  'ui.safety-gate': { block: false },
  'verify.codebase-drift': { skipped: true },
  'verify.context-drift': { skipped: true },
  'verify.schema-drift': { drift_detected: false },
};

describe('#6089 rows 32, 33: every registry gate takes the words of every dispatch line', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('the gates and the line shapes are known', () => {
    assert.deepEqual(HOOK_GATES, Object.keys(GATE_RESULTS).sort());
    assert.deepEqual(dispatchLines().map((l) => l.file).sort(), Object.keys(DISPATCH_POINTS).sort());
    for (const { names } of dispatchLines()) for (const name of names) assert.ok(name in DISPATCH_VALUES, name);
  });

  for (const gate of HOOK_GATES) {
    test(gate, () => {
      const root = makeProject();
      try {
        const points = LOOP_GATES.filter(([g]) => g === gate).map(([, point]) => point);
        const reaching = dispatchLines().filter((l) => points.includes(DISPATCH_POINTS[l.file]));
        assert.equal(new Set(reaching.map((l) => DISPATCH_POINTS[l.file])).size, new Set(points).size, `${gate}: ${points}`);
        for (const { names } of reaching) {
          let forms = [[]];
          for (const name of names) forms = forms.flatMap((form) => DISPATCH_VALUES[name].map((value) => [...form, value]));
          for (const words of forms) {
            const r = run(root, ['check', gate, ...words, '--raw']);
            const context = `check ${gate} ${JSON.stringify(words)}: ${r.stderr}`;
            // context-drift does not resolve a phase DIRECTORY today: exit 69, "unresolvable".
            const unresolvable = gate === 'verify.context-drift' && words[0] === GAMMA;
            assert.equal(r.exitCode, unresolvable ? 69 : 0, context);
            if (!unresolvable) {
              assert.deepEqual(pick(JSON.parse(r.stdout), Object.keys(GATE_RESULTS[gate])), GATE_RESULTS[gate], context);
            }
            // Only gap-analysis reads the second word; every other gate answers as for one word.
            if (words.length > 1 && gate !== 'gap-analysis.plan-post') {
              const one = run(root, ['check', gate, words[0], '--raw']);
              assert.deepEqual([r.exitCode, r.stdout], [one.exitCode, one.stdout], context);
            }
          }
        }
      } finally {
        cleanup(root);
      }
    });
  }
});

// Matrix row 2: one argv per shipped call the scan of tests/helpers/shipped-verb-calls.cjs finds
// for the five families, with fixture values, and the exit status it has today.
const SHIPPED_FILES = {
  ...REFACTOR_FILES,
  '.planning/config.json': JSON.stringify({
    refactor: { trigger_enabled: true, complexity_threshold: 1, threshold: 1 },
    graphify: { enabled: true },
    claude_orchestration: { enabled: true, workflow_backend: true },
  }),
  '.planning/graphs/graph.json': GRAPH_FILES['.planning/graphs/graph.json'],
  ...BATCH_FILES,
  ...CONTEXT_FILES,
  'waves.json': ORCH_FILES['waves.json'],
  'rec.json': '{}',
};
const EXCLUDES = [':(icase)*.test.*', ':(glob,icase)**/test_*.py'].flatMap((p) => ['--pathspec', p]);
const UNIT = ['check', 'evaluation-scope', '--plan', '03-01'];
const SHIPPED_GATES_AND_FAMILIES = [
  [0, 'check evaluation-scope --phase 3'],
  [1, 'check tdd-red-evidence', 'sdk_missing_arg', 'requires a record path'],
  [0, 'check tdd-red-evidence rec.json'],
  [69, 'check verify-command-paths'],
  [0, 'check verify-command-paths 3'],
  [0, `check verify-command-paths --dir ${GAMMA}`],
  [69, 'check verify-failure-directions'],
  [0, 'check verify-failure-directions 3'],
  [0, 'check decision-coverage-plan 3 3'],
  [0, `check decision-coverage-plan 3 --context ${PHASE_CONTEXT}`],
  [0, `check decision-coverage-plan --context ${PHASE_CONTEXT} 3`],
  [0, `check decision-coverage-verify 3 ${PHASE_CONTEXT}`],
  [0, `check decision-format ${PHASE_CONTEXT}`],
  [0, `check decision-format --context ${PHASE_CONTEXT}`],
  [1, 'check prohibition-enforcement 3', 'sdk_missing_arg', 'requires a JSON request'],
  [69, 'check ui-safety-gate 99'],
  [0, 'check ui-plan-gate 3'],
  [0, 'check auto-mode'],
  [1, 'check predicate', 'sdk_missing_arg', 'predicate requires --predicate <json>'],
  [0, ['check', 'predicate', '--predicate', HOLDS, '--phase-dir', GAMMA, '--phase-number', '03']],
  [0, ['check', 'predicate', '--predicate', HOLDS, '--phase-dir', GAMMA, '--phase-number', '3', '--phase-req-ids', 'R1']],
  [0, ['check', 'predicate', '--predicate', HOLDS, '--phase-dir', '--phase-number', '--phase-req-ids']],
  [1, 'check evaluation-scope', 'usage', 'exactly one of --phase <phase>'],
  [0, 'check evaluation-scope --phase 3 --since HEAD'],
  [1, 'check evaluation-scope --phase 3 --since', 'usage', '--since requires a value'],
  [0, 'check evaluation-scope --plan 03-01'],
  [0, 'check evaluation-scope --quick abc --include-files'],
  [0, `check evaluation-scope --phase-dir ${GAMMA}`],
  [0, [...UNIT, '--commits-only', '--milestone-bound', '--max-commits', '30']],
  [0, [...UNIT, '--commits-only', '--milestone-bound', '--max-commits', '1', ...EXCLUDES]],
  [0, [...UNIT, '--commits-only']],
  [0, [...UNIT, '--ref', 'HEAD', '--commits-only', '--committed-since', '1 hour ago']],
  [0, [...UNIT, '--all-branches', '--commits-only', '--committed-since', '2020-01-01']],
  [0, 'graphify status'],
  [0, 'graphify query auth'],
  [1, 'graphify query', 'usage', 'Usage: gsd-tools graphify query <term>'],
  [0, 'graphify query auth --budget 1500'],
  [0, 'graphify query auth --budget 2000'],
  [0, 'graphify diff'],
  [0, 'graphify build'],
  [0, 'graphify build snapshot'],
  [0, `claude-orchestration resolve-wave-dispatch --waves waves.json --run-id r --runtime claude --phase-dir ${GAMMA}`],
  [0, 'claude-orchestration detect-backend'],
  [0, `claude-orchestration emit-workflow --waves waves.json --run-id phase-01-foo --phase-dir ${GAMMA}`],
  [1, 'claude-orchestration emit-workflow', 'unknown', 'emit-workflow requires --waves <path>'],
  [1, 'claude-orchestration resolve-wave-dispatch', 'unknown', 'resolve-wave-dispatch requires --waves <path>'],
  [0, 'refactor evaluate --phase 3'],
  [0, 'refactor evaluate --phase 3 --since HEAD'],
  [1, 'refactor evaluate', 'refactor_usage', 'Usage: gsd-tools refactor evaluate'],
  [0, 'refactor status'],
  [0, 'refactor status --phase 3'],
  [0, 'refactor accept --phase 3'],
  [0, ['refactor', 'decline', '--phase', '3', '--reason', 'flat dispatch table, not a real hotspot']],
  [0, 'quick-batch parse-args --stdin'],
  [0, 'quick-batch create --file tasks.md --base-revision abc'],
  [1, 'quick-batch complete --batch x --quick-id q --description d --date 2026-01-01 --commit abc --directory dd', 'usage', 'no BATCH.json found for batch x'],
  [1, 'quick-batch update --batch x --head-revision abc', 'usage', 'no BATCH.json found for batch x'],
  [1, ['quick-batch', 'update', '--batch', 'x', '--updates', '[{"quickId":"x","dispatchedWorktree":null}]'], 'usage', 'no BATCH.json found for batch x'],
  [1, 'quick-batch resume --batch', 'usage', 'Usage: gsd-tools quick-batch resume'],
  [1, 'quick-batch resume --batch x', 'usage', 'no BATCH.json found for batch x'],
  [1, 'quick-batch resume --batch x --current-base-revision abc', 'usage', 'no BATCH.json found for batch x'],
  [0, ['quick-batch', 'merge-eligible', '--wave-order', '["a"]', '--ready', '["a"]']],
  [0, ['quick-batch', 'cleanup-entry', '--agent-id', 'agent-3', '--worktree-path', '/tmp/w', '--branch', 'b', '--expected-base', 'abc',
    '--allowed-bases', '["abc"]', '--plan-content', '---\nfiles_modified: [a]\n---\n']],
  [0, 'quick-batch merge-routing --kind merge_failed --detail conflict'],
  [0, 'quick-batch effective-concurrency --jobs auto --task-count 4 --capacity 8 --isolation harness-worktree'],
  [0, 'quick-batch effective-concurrency --jobs 2 --task-count 4 --capacity 8 --isolation harness-worktree --mutating'],
  [0, 'quick-batch verification-routing --status passed'],
  [0, ['quick-batch', 'filter-executed', '--eligible', '["a"]', '--executed', '[]']],
  [0, ['quick-batch', 'spawn-plan', '--eligible', '["a"]', '--capacity', '2', '--in-flight', '0']],
];
// `accept` and `decline` need a proposal to act on.
const needsProposal = (argv) => argv[0] === 'refactor' && ['accept', 'decline'].includes(argv[1]);

suite('#6089 row 3: shipped calls of the five families exit as before', SHIPPED_GATES_AND_FAMILIES.map(([exit, form, reason, message]) => {
  const argv = typeof form === 'string' ? form.split(' ') : form;
  return lock(argv.join(' '), argv, exit === 1 ? { exit, reason, message } : { exit }, { files: SHIPPED_FILES, pre: needsProposal(argv) ? EVALUATED : [] });
}));

// ─── #6089: the behavior the migration changes ─────────────────────────────
// These cases fail until the five families read their flags from the registry. An unknown flag and
// a word too many, verb by verb, are in tests/cli-surface-parity.test.cjs.

describe('#6089 rows 7, 11: a user text that names --stdin does not read stdin', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [name, argv] of [['--text "--stdin"', ['--text', '--stdin']], ['-- --stdin', ['--', '--stdin']]]) {
    test(name, () => {
      const root = makeProject();
      try {
        // stdin would parse to jobs 9: a result of "auto" shows it was not read.
        const r = runNode([TOOLS_PATH, 'quick-batch', 'parse-args', ...argv], { cwd: root, input: '--jobs 9', timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
        assert.equal(r.exitCode, 0, r.summary);
        assert.deepEqual(JSON.parse(r.stdout), parsed('auto', false, false));
      } finally {
        cleanup(root);
      }
    });
  }
});

suite('#6089 row 15: an ordinary value flag followed by a flag has no value', [
  qb('create --file --options', ['create', '--file', '--options', '{}'], usageText('Usage: gsd-tools quick-batch create')),
  qb('resume --batch --current-base-revision', ['resume', '--batch', '--current-base-revision', 'abc'],
    usageText('Usage: gsd-tools quick-batch resume')),
]);

suite('#6089 row 26: graphify query reads --budget on either side of the term', [
  gf('query --budget before the term', ['query', '--budget', '5', 'term'], ok({ json: { term: 'term', budget_met: false } })),
]);

suite('#6089 row 30: graphify build takes no word but "snapshot"', [
  gf('build snapshto', ['build', 'snapshto'], usageText('graphify build takes no word but "snapshot"')),
  gf('build with an empty word builds', ['build', ''], ok()),
]);

suite('#6089 row 37: verify-command-paths refuses --dir=', [
  ck('verify-command-paths --dir=x', ['verify-command-paths', `--dir=${GAMMA}`], usageText(`unknown flag "--dir=${GAMMA}"`)),
]);

suite('#6089 rows 38, 39: evaluation-scope words and a flag-shaped value', [
  ck('evaluation-scope stray word takes the seam\'s text', ['evaluation-scope', '--phase', '3', 'x'],
    usageText('check evaluation-scope: unexpected positional argument "x"')),
  ck('evaluation-scope --since before a flag', ['evaluation-scope', '--plan', '03-01', '--since', '--plan'],
    usageText('check evaluation-scope: --since requires a value')),
]);

// ─── #6089 after review ────────────────────────────────────────────────────

// `--json` was ignored by these verbs before they declared their flags, so it stays accepted.
suite('#6089 amendment 1: a trailing --json stays accepted', [
  qb('verification-routing --json', ['verification-routing', '--status', 'gaps_found', '--json'], ok({ json: { action: 'fail' } })),
  qb('parse-args --text --json is the text', ['parse-args', '--text', '--json'], ok()),
  co('detect-backend --json', ['detect-backend', '--runtime', 'claude', '--json'], ok(), { files: ORCH_FILES }),
  rf('status --json', ['status', '--json'], ok()),
  rf('evaluate --since HEAD~1 --json', ['evaluate', '--phase', '3', '--since', 'HEAD~1', '--json'], TRIGGERED),
  gf('query term --json', ['query', 'term', '--json'], ok({ json: { term: 'term' } })),
  ck('ui-plan-gate --json', ['ui-plan-gate', '3', '--json'], ok({ json: BLOCKS_NOTHING })),
  ck('ui.plan-gate --json', ['ui.plan-gate', '3', '--json'], ok({ json: BLOCKS_NOTHING })),
  lock('check.ui-plan-gate --json', ['check.ui-plan-gate', '3', '--json'], ok({ json: BLOCKS_NOTHING })),
  ck('gap-analysis-plan-post --json', ['gap-analysis-plan-post', GAMMA, '--json'], ok()),
  ck('evaluation-scope --json was refused and still is', ['evaluation-scope', '--phase', '3', '--json'],
    usageText('check evaluation-scope: unknown argument: --json')),
  qb('cleanup-entry --plan-content --json keeps the text', [...CLEANUP, '--plan-content', '--json'], cleanupEntry([])),
  qb('--detail --json keeps the text', ['merge-routing', '--kind', 'merge_failed', '--detail', '--json'],
    ok({ json: { failureReason: 'merge_failed: --json' } })),
  qb('a verbatim value that names a value flag opens no value slot', ['merge-routing', '--kind', 'merge_failed', '--detail', '--kind', '--json'],
    ok({ json: { failureReason: 'merge_failed: --kind' } })),
]);

describe('#6089 amendment 1: the words after -- are left alone', () => {
  const { withoutIgnoredFlags } = require('../gsd-core/bin/lib/cli-surface.cjs');
  test('--json after -- stays, before it goes', () => {
    assert.deepEqual(withoutIgnoredFlags(['quick-batch', 'parse-args', '--json', '--', '--json']),
      ['quick-batch', 'parse-args', '--', '--json']);
  });
  test('the value slot of a repeatable flag is left alone', () => {
    const argv = ['check', 'decision-coverage-plan', '3', '--context', '--json'];
    assert.deepEqual(withoutIgnoredFlags(argv), argv);
  });
});

// An optional value flag given without a value is refused; `''` (an unset variable) is read as before.
const missing = (flag) => usageText(`Missing value for --${flag}`);
const bareAndBeforeFlag = (make, id, argv, flag, next) => [
  make(`${id} --${flag} last`, [...argv, `--${flag}`], missing(flag)),
  make(`${id} --${flag} before a flag`, [...argv, `--${flag}`, ...next], missing(flag)),
];
const RESUME = ['resume', '--batch', 'zz'];
const COMPLETE = ['complete', '--batch', 'zz', '--quick-id', 'q', '--description', 'd', '--date', '2026-01-01', '--commit', 'abc'];
const CREATE = ['create', '--file', 'tasks.md'];
const SPAWN = ['spawn-plan', '--eligible', '["a"]', '--capacity', '2', '--in-flight', '0'];
const CONCURRENCY = ['effective-concurrency', '--jobs', '2', '--task-count', '4', '--capacity', '8'];

suite('#6089 row 15a: an optional quick-batch value flag without a value is refused', [
  ...bareAndBeforeFlag(qb, 'create', CREATE, 'base-revision', ['--options', '{}']),
  ...bareAndBeforeFlag(qb, 'create', CREATE, 'options', ['--base-revision', 'abc']),
  ...bareAndBeforeFlag(qb, 'resume', RESUME, 'current-base-revision', ['--batch', 'zz']),
  ...bareAndBeforeFlag(qb, 'complete', COMPLETE, 'directory', ['--batch', 'zz']),
  ...bareAndBeforeFlag(qb, 'spawn-plan', SPAWN, 'refused', ['--capacity', '2']),
  ...bareAndBeforeFlag(qb, 'cleanup-entry', [...CLEANUP, '--plan-content', 'p'], 'allowed-bases', ['--branch', 'b']),
  ...bareAndBeforeFlag(qb, 'cleanup-entry', [...CLEANUP, '--plan-content', 'p'], 'agent-id', ['--branch', 'b']),
  ...bareAndBeforeFlag(qb, 'effective-concurrency', CONCURRENCY, 'isolation', ['--mutating']),
  qb('merge-routing --detail last', ['merge-routing', '--kind', 'merged', '--detail'], missing('detail')),
  qb('parse-args --text last', ['parse-args', '--text'], missing('text')),
]);

suite('#6089 row 15a: an empty quick-batch value is read as before', [
  qb('create --base-revision empty', [...CREATE, '--base-revision', ''], ok({ after: { clean: false } }), { files: BATCH_FILES }),
  qb('create --options empty', [...CREATE, '--options', ''], usageText('--options is not valid JSON'), { files: BATCH_FILES }),
  qb('resume --current-base-revision empty', [...RESUME, '--current-base-revision', ''], usageText('no BATCH.json found for batch zz')),
  qb('complete --directory empty', [...COMPLETE, '--directory', ''], usageText('no BATCH.json found for batch zz')),
  qb('spawn-plan --refused empty', [...SPAWN, '--refused', ''], usageText('--refused is not valid JSON')),
  qb('cleanup-entry --allowed-bases empty', [...CLEANUP, '--plan-content', 'p', '--allowed-bases', ''], usageText('--allowed-bases is not valid JSON')),
  qb('cleanup-entry --agent-id empty', [...CLEANUP, '--plan-content', 'p', '--agent-id', ''], ok({ json: { agent_id: '' } })),
  qb('merge-routing --detail empty', ['merge-routing', '--kind', 'merged', '--detail', ''], ok()),
]);

const ORCH_OPTIONAL = [
  ['detect-backend', ['detect-backend'], ['runtime', 'agent-sdk-version']],
  ['emit-workflow', EMIT, ['phase-dir', 'budget', 'executor-model']],
  ['resolve-wave-dispatch', ['resolve-wave-dispatch', '--waves', 'waves.json', '--run-id', 'r1'],
    ['runtime', 'agent-sdk-version', 'phase-dir', 'budget', 'executor-model']],
];
const coFiles = (id, argv, expect) => co(id, argv, expect, { files: ORCH_FILES });

suite('#6089 row 15a: claude-orchestration optional value flags', ORCH_OPTIONAL.flatMap(([verb, argv, flags]) =>
  flags.flatMap((flag) => [
    ...bareAndBeforeFlag(coFiles, verb, argv, flag, [`--${flags.find((f) => f !== flag)}`, 'x']),
    coFiles(`${verb} --${flag} empty`, [...argv, `--${flag}`, ''], ok()),
  ])));

suite('#6089 row 15a: prohibition-enforcement --json and refactor evaluate --since', [
  ck('prohibition-enforcement --json last', ['prohibition-enforcement', '--json'], missing('json')),
  ck('prohibition-enforcement --json before a flag', ['prohibition-enforcement', '--json', '--json', '{}'], missing('json')),
  ck('prohibition-enforcement --json empty', ['prohibition-enforcement', '--json', ''], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a JSON request' }),
  rf('evaluate --since last', ['evaluate', '--phase', '3', '--since'], { exit: 1, reason: 'refactor_usage', message: 'Missing value for --since' }),
  rf('evaluate --since before a flag', ['evaluate', '--since', '--phase', '3'], { exit: 1, reason: 'refactor_usage', message: 'Missing value for --since' }),
  rf('evaluate --since empty', ['evaluate', '--phase', '3', '--since', ''], TRIGGERED),
  rf('evaluate --since= empty', ['evaluate', '--phase', '3', '--since='], TRIGGERED),
]);

// The entry point takes every --raw before a bare `--`, so no verb declares it; the tail is passed on as written.
suite('#6089: --raw stays accepted by the five families, wherever it stands', [
  ...[
    [['quick-batch', 'verification-routing', '--status', 'passed'], { action: 'complete' }],
    [['claude-orchestration', 'detect-backend', '--runtime', 'claude'], { backend: 'workflow' }, ORCH_FILES],
    [['refactor', 'evaluate', '--phase', '3', '--since', 'HEAD~1'], TRIGGERED.json, REFACTOR_FILES],
    [['graphify', 'status'], { exists: true, node_count: 1 }, GRAPH_FILES],
    [['check', 'decision-format', PHASE_CONTEXT], { passed: true }, CONTEXT_FILES],
  ].flatMap(([argv, json, files]) => [
    ['after', [...argv, '--raw']],
    ['before', ['--raw', ...argv]],
    ['through query', ['query', ...argv, '--raw']],
    ['twice', [...argv, '--raw', '--raw']],
  ].map(([where, spelled]) => lock(`${argv[0]} --raw ${where}`, spelled, ok({ json }), { files }))),
  lock('roadmap analyze --raw twice', ['roadmap', 'analyze', '--raw', '--raw'],
    ok({ json: { milestones: [{ heading: 'Roadmap v1.0: Core', version: 'v1.0' }] } })),
  lock('--raw after -- reaches the wrapped command',
    ['run-with-timeout', '30', '--', process.execPath, '-e', 'process.stdout.write(process.argv.slice(1).join(" "))', '--', '--raw', '--raw'],
    ok({ text: '--raw --raw' })),
]);

// An unset shell variable must not lift the cap of one for a mutating round without isolation.
suite('#6089 amendment 3: --mutating with no isolation is capped at one', [
  qb('--isolation empty', [...CONCURRENCY, '--isolation', '', '--mutating'], ok({ json: { concurrency: 1 } })),
  qb('no --isolation', [...CONCURRENCY, '--mutating'], ok({ json: { concurrency: 1 } })),
  qb('no --isolation, not mutating', CONCURRENCY, ok({ json: { concurrency: 2 } })),
]);

describe('#6089 amendment 3: computeEffectiveConcurrency', () => {
  const { computeEffectiveConcurrency } = require('../gsd-core/bin/lib/quick-batch-dispatch.cjs');
  const input = { jobs: 'auto', taskCount: 4, capacity: 8, mutating: true };
  test('only a mode that isolates lifts the cap of one', () => {
    for (const isolation of ['', ' ', undefined, 'none', 'NONE', 'null', 'worktree', 'bogus']) {
      assert.equal(computeEffectiveConcurrency({ ...input, isolation }), 1, JSON.stringify(isolation));
    }
    for (const isolation of ['harness-worktree', 'orchestrator-worktree']) {
      assert.equal(computeEffectiveConcurrency({ ...input, isolation }), 8, isolation);
    }
  });
});

suite('#6089 amendment 1: --json before the word', [
  ck('verify-command-paths --json before the word', ['verify-command-paths', '--json', '3'], ok({ json: { status: 'ok' } })),
]);

describe('#6089: a gate refuses --__proto__ like any other unknown flag', () => {
  const { readGateArgs } = require('../gsd-core/bin/lib/gate-args.cjs');
  test('readGateArgs', () => {
    const read = readGateArgs('ui-plan-gate', ['3', '--__proto__', 'x']);
    assert.match(read.failure.message, /unknown flag "--__proto__"/);
  });
});

describe('#6089 amendment 4: the graphify command reads the term as data', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('a term with $(…) reaches gsd-tools as typed and runs nothing', { skip: process.platform === 'win32' }, () => {
    const command = fs.readFileSync(path.join(__dirname, '..', 'commands', 'gsd', 'graphify.md'), 'utf8');
    const lines = splitLines(command.split('### Step 2a -- Query')[1]);
    const block = lines.slice(lines.indexOf('```bash') + 1);
    const script = block.slice(0, block.indexOf('```')).filter((line) => !line.startsWith('_GSD_SHIM_NAME=')).join('\n');
    const root = makeProject();
    try {
      const term = 'a "b" $(touch pwned) `touch pwned`';
      const r = runHook('-c', [`gsd_run() { printf '%s\\n' "$@"; }\n${script.replace('<term>', () => term)}`], { interpreter: 'bash', cwd: root, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.summary);
      assert.deepEqual(r.stdout.split('\n').slice(0, 3), ['graphify', 'query', term]);
      assert.equal(fs.existsSync(path.join(root, 'pwned')), false);
    } finally {
      cleanup(root);
    }
  });

  /** The Step 2a block of the graphify file an install writes, whose heredoc marker carries a nonce. */
  function installedQueryBlock(configDir) {
    for (const entry of fs.readdirSync(configDir, { recursive: true })) {
      const file = path.join(configDir, String(entry));
      // The corpus under gsd-core/commands stays canonical; only what a runtime loads is stamped.
      if (!file.endsWith('.md') || String(entry).startsWith('gsd-core')) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes("<<'GSD_TERM_END")) continue;
      const lines = splitLines(text.split('### Step 2a -- Query')[1]);
      const block = lines.slice(lines.indexOf('```bash') + 1);
      return block.slice(0, block.indexOf('```')).filter((line) => !line.startsWith('_GSD_SHIM_NAME=')).join('\n');
    }
    return assert.fail('the install wrote no graphify query block');
  }

  test('in an installed copy a term line that is the marker stays data', { skip: process.platform === 'win32' }, () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global' });
    try {
      const block = installedQueryBlock(configDir);
      const term = 'foo\nGSD_TERM_END\ntouch pwned';
      const script = `gsd_run() { printf '%s\\n' "$@"; }\n${block.replace('<term>', () => term)}`;
      const shells = ['bash', 'zsh'].filter((sh) => sh === 'bash' || runHook('-c', ['true'], { interpreter: sh }).exitCode === 0);
      for (const shell of shells) {
        const r = runHook('-c', [script], { interpreter: shell, cwd: root, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
        assert.equal(r.exitCode, 0, `${shell}: ${r.summary}`);
        assert.equal(fs.existsSync(path.join(root, 'pwned')), false, `${shell}: a term line ran`);
        assert.deepEqual(r.stdout.split('\n').slice(0, 5), ['graphify', 'query', ...term.split('\n')], shell);
      }
    } finally {
      cleanup(root);
    }
  });
});

// ─── #6089 amendment 8: what a repeated flag does ──────────────────────────

/** The repeatable flags that are collected as a list: every value is used, so they carry neither key. */
const COLLECTED_LISTS = ['check.evaluation-scope pathspec', 'prompt-budget plan-file', 'verification.fingerprint files'];

const envIs = (test) => JSON.stringify({ kind: 'command-exit-zero', command: test });
const EMPTY_INDEX = '{"phase":"3","plans":[]}';
const withFlag = (argv, flag, ...values) => [...argv, ...values.flatMap((v) => [`--${flag}`, v])];
const row = (verb, flag, argv, a, b, more = {}) => ({ verb, flag, argv, a, b, ...more });
const contextRow = (verb, argv) => row(`check.${verb}`, 'context', ['check', verb, ...argv], 'nope', PHASE_CONTEXT, { files: CONTEXT_FILES });
const predicateRow = (flag, command, a, b) => row('check.predicate', flag, ['check', 'predicate', '--predicate', envIs(command)], a, b, { posix: true });
const reasonLine = (root) => /^\s*reason: .*$/m.exec(read(root, REFACTOR_DOC))?.[0];

const LAST_WINS = [
  row('restore-custom-files', 'config-dir', ['restore-custom-files'], 'nope', 'cfg', { files: { 'cfg/keep.txt': 'x\n' } }),
  row('phase.add', 'id', ['phase', 'add', 'new', 'thing'], 'AA-01', 'BB-02', { files: CUSTOM_IDS }),
  row('verification.all-summarized', 'plan-index', ['verification', 'all-summarized', GAMMA], 'bad', EMPTY_INDEX),
  row('verification.all-summarized', 'phase-marked', ['verification', 'all-summarized', GAMMA, '--plan-index', EMPTY_INDEX], 'true', 'false'),
  row('refactor.evaluate', 'since', ['refactor', 'evaluate', '--phase', '3'], 'HEAD', 'HEAD~1', { files: REFACTOR_FILES }),
  row('refactor.decline', 'reason', ['refactor', 'decline', '--phase', '3'], 'first-zz', 'last-yy', { files: REFACTOR_FILES, pre: EVALUATED, see: reasonLine }),
  contextRow('decision-coverage-plan', [GAMMA]),
  contextRow('decision-format', []),
  row('check.predicate', 'predicate', ['check', 'predicate'], 'bad', HOLDS),
  predicateRow('phase-number', 'test "$GSD_GATE_PHASE_NUMBER" = 2', '1', '2'),
  predicateRow('phase-req-ids', 'test "$GSD_GATE_PHASE_REQ_IDS" = B', 'A', 'B'),
  predicateRow('phase-dir', 'test "${GSD_GATE_PHASE_DIR##*/}" = 03-gamma', '.planning/phases/01-alpha', GAMMA),
  row('check.verify-command-paths', 'dir', ['check', 'verify-command-paths', '3'], 'nope', GAMMA),
];

const REFUSED_IF_REPEATED = [
  ...['execute-phase', 'plan-phase', 'verify-work', 'phase-op', 'code-review', 'review', 'discuss-phase-assumptions']
    .map((sub) => row(`init.${sub}`, 'phase', ['init', sub], '1', '3')),
  row('init.todos', 'phase', ['init', 'todos'], 'ui', 'api'),
  row('phase.complete', 'phase', ['phase', 'complete'], '1', '3'),
  row('phase.list-plans', 'phase', ['phase', 'list-plans'], '1', '3'),
  row('state.prune', 'keep-recent', ['state', 'prune', '--dry-run'], '1', '2'),
  ...['evaluate', 'status', 'accept', 'decline']
    .map((sub) => row(`refactor.${sub}`, 'phase', ['refactor', sub], '3', '4', { files: REFACTOR_FILES })),
];

const REPEAT_REFUSAL = /given more than once|two different|Invalid --phase value/;

/** Run one row in a fresh project with these values of the flag, and return what can be told apart. */
function repeated(c, ...values) {
  const root = makeProject(c.files);
  try {
    for (const step of c.pre ?? []) assert.equal(run(root, step).exitCode, 0, `${c.verb}: setup`);
    const r = run(root, withFlag(c.argv, c.flag, ...values));
    // Stdout is JSON, where the backslashes of a Windows path are doubled; some verbs print it with slashes.
    const spellings = [JSON.stringify(root).slice(1, -1), root, root.split(path.sep).join('/')];
    const stable = (text) => spellings.reduce((out, spelled) => out.split(spelled).join('<root>'), String(text))
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, '<time>');
    const seen = c.see ? c.see(root) : { out: stable(r.stdout), message: stable(r.body?.message) };
    return { exit: r.exitCode, message: String(r.body?.message), seen: { exit: r.exitCode, seen } };
  } finally {
    cleanup(root);
  }
}

describe('#6089 amendment 8: every repeatable flag says what a repeat does, and does it', () => {
  const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
  before(setUpSuite);
  after(tearDownSuite);

  const listed = (key) => Object.entries(CLI_SURFACE).flatMap(([verb, spec]) => (spec[key] ?? []).map((flag) => `${verb} ${flag}`)).sort();
  const named = (rows) => rows.map((c) => `${c.verb} ${c.flag}`).sort();

  test('the two lists are disjoint, repeatable, and with the collected lists cover every repeatable flag', () => {
    const lastWins = listed('lastWinsFlags');
    const refused = listed('refusedIfRepeatedFlags');
    assert.deepEqual(lastWins.filter((k) => refused.includes(k)), []);
    assert.deepEqual([...lastWins, ...refused, ...COLLECTED_LISTS].sort(), listed('repeatableFlags'));
  });

  test('every listed flag has a behavior row below', () => {
    assert.deepEqual(named(LAST_WINS), listed('lastWinsFlags'));
    assert.deepEqual(named(REFUSED_IF_REPEATED), listed('refusedIfRepeatedFlags'));
  });

  for (const c of LAST_WINS) {
    test(`${c.verb} --${c.flag}: the last value wins`, { skip: c.posix && process.platform === 'win32' }, () => {
      const both = repeated(c, c.a, c.b).seen;
      assert.deepEqual(both, repeated(c, c.b).seen);
      assert.notDeepEqual(both, repeated(c, c.a).seen, 'the two values must give different results');
    });
  }

  for (const c of REFUSED_IF_REPEATED) {
    test(`${c.verb} --${c.flag}: a second value is refused`, () => {
      const both = repeated(c, c.a, c.b);
      assert.notEqual(both.exit, 0, both.message);
      assert.match(both.message, REPEAT_REFUSAL);
      assert.doesNotMatch(repeated(c, c.a).message, REPEAT_REFUSAL);
    });
  }
});

// ─── #6089 amendment 9: a refused create stops quick-batch ─────────────────

describe('#6089 amendment 9: batch-init reads the exit code of create', () => {
  before(setUpSuite);
  after(tearDownSuite);

  const step = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick-batch', 'steps', 'batch-init.md'), 'utf8');
  const fences = [];
  let open = null;
  for (const line of splitLines(step)) {
    if (open === null && line === '```bash') open = [];
    else if (open !== null && line === '```') {
      fences.push(open.filter((l) => !l.startsWith('_GSD_SHIM_NAME=')).join('\n'));
      open = null;
    } else if (open !== null) open.push(line);
  }
  const [fromFile, fromInline, readResult] = fences;

  for (const [name, create] of [['--file', fromFile], ['inline', fromInline]]) {
    for (const code of [0, 1]) {
      test(`the ${name} block leaves QB_CREATE_RC=${code} when create exits ${code}`, { skip: process.platform === 'win32' }, () => {
        const root = makeProject();
        try {
          const script = [
            `gsd_run() { echo '{}'; return ${code}; }`,
            'quick_dir="$PWD/.planning/quick"',
            "TASK_FILE=tasks.md",
            "INLINE_TASK_LIST='- a'",
            create,
            readResult,
            'echo "rc=$QB_CREATE_RC"',
          ].join('\n');
          const r = runHook('-c', [script], { interpreter: 'bash', cwd: root, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
          assert.equal(r.exitCode, 0, r.summary);
          assert.equal(r.stdout.trim().split('\n').pop(), `rc=${code}`);
        } finally {
          cleanup(root);
        }
      });
    }
  }
});

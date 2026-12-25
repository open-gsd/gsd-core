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
const { runGit, runNode } = require('./helpers/process-seam.cjs');

const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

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
  {"id":"ms complete check-gates","argv":["milestone","complete","v1.0","--dry-run","--check-gates"],"expect":{"exit":0,"reason":null,"shape":"keys:accomplishments,dry_run,gate_warnings,name,stats,version,would_archive,would_refuse,would_update"}},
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
  env.scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6088-locks-')));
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

'use strict';

// The config files hold the search API keys (#7417). What is checked, in the files listed below and no others:
// - WORKFLOWS read through `config-get --all`, which masks keys, and no line is a bare `cat` of the config path.
// - COMMANDS read through `config-get --all` and do not tell the model to Read `{planning_root}/config.json`.
// - FRAGMENTS read `mempalace.*` keys through `config-get`, do not say to read `.planning/config.json`, and have no
//   `{phase_dir}` in a fence: a directory name pasted into shell text can run a command.
// - FORENSICS reads through `config-get --all`, removes keys from the whole report, which can become a GitHub issue,
//   and does not list the config file as a file to read.
// - SETTINGS_PAGES and FRAGMENTS carry the workstream argument on every `gsd_run` config-get, config-set,
//   config-ensure-section, config-path and capability set command to copy, so reads and writes use one file.

const WORKFLOWS = ['settings', 'settings-advanced', 'complete-milestone', 'transition'];
const COMMANDS = ['graphify', 'mempalace-capture', 'mempalace-recall'];
const FRAGMENTS = ['recall-discuss', 'capture-problems'];
const FORENSICS = 'gsd-core/workflows/forensics.md';
// A `cat` of the config path that is not piped into a filter prints the whole file.
const WHOLE_FILE_CAT = /^[ \t]*cat[ \t]+"\$\{?(?:GSD_)?CONFIG_PATH\}?"[ \t]*(?:2>\/dev\/null[ \t]*)?(?:\|\|.*)?$/m;
const SETTINGS_PAGES = ['settings', 'settings-advanced', 'settings-integrations'];
const WS_ARG = '${GSD_WS:+--ws=${GSD_WS##* }}';
const WS_DEFINITION = `WS="${WS_ARG}"`;

// `$WS`, or `${WS:+$WS}`, which shellcheck accepts unquoted; both add no argument when empty.
const WS_USE = /\s(?:\$WS(?![A-Za-z0-9_])|\$\{WS:\+\$WS\})/;

// True when every command to copy carries the workstream argument: written out, or through WS in a fence that
// defines it (each fence is its own shell). A command name closed by a backtick is a mention, not a command.
function everyCommandCarriesWs(text) {
  let fenced = false;
  let defined = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*```/.test(line)) {
      fenced = !fenced;
      defined = false;
      continue;
    }
    if (fenced && line.trim() === WS_DEFINITION) defined = true;
    for (const match of line.matchAll(/gsd_run (?:query )?(?:config-(?:get|set|ensure-section|path)|capability set)\b(?!`)/g)) {
      const command = line.slice(match.index).split('`')[0];
      if (!command.includes(WS_ARG) && !(defined && WS_USE.test(command))) return false;
    }
  }
  return true;
}

// True when no fenced line holds the `{phase_dir}` placeholder.
function noPhaseDirInFence(text) {
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^[ \t]*```/.test(line)) fenced = !fenced;
    else if (fenced && line.includes('{phase_dir}')) return false;
  }
  return true;
}

module.exports = {
  id: 'config-printout-masked',
  issue: '#7417',
  check(ctx) {
    for (const name of WORKFLOWS) {
      ctx.doc(`gsd-core/workflows/${name}.md`)
        .has(/gsd_run query config-get --all\b/, 'the config must be read through config-get --all, which masks API keys')
        .satisfies((text) => !WHOLE_FILE_CAT.test(text), 'the config file must never be printed whole');
    }
    for (const name of COMMANDS) {
      ctx.doc(`commands/gsd/${name}.md`)
        .has(/gsd_run query config-get --all\b/, 'the config gate must read through config-get --all, which masks API keys')
        .satisfies((text) => !/Read `\{planning_root\}\/config\.json`/.test(text), 'the config file must not be opened with the Read tool');
    }
    for (const name of FRAGMENTS) {
      ctx.doc(`capabilities/mempalace/fragments/${name}.md`)
        .has(/gsd_run query config-get "mempalace\./, 'the config gate must read each setting through config-get, which merges root and workstream')
        .satisfies((text) => !/Read `\.planning\/config\.json`/.test(text), 'the config file must not be opened to read the gate')
        .satisfies(everyCommandCarriesWs, 'every config read must carry the workstream argument')
        .satisfies(noPhaseDirInFence, 'the phase directory must not be pasted into a shell fence');
    }
    for (const name of SETTINGS_PAGES) {
      ctx.doc(`gsd-core/workflows/${name}.md`)
        .satisfies(everyCommandCarriesWs, 'every config command must carry the workstream argument, or $WS in a fence that defines it');
    }
    ctx.doc(FORENSICS)
      .has(/gsd_run query config-get --all\b/, 'the config must be read through config-get --all, which masks API keys')
      .has(/credentials from the whole report/, 'keys must be removed from the whole report, not one source of it')
      .satisfies((text) => !/^- `\{planning_root\}\/config\.json`/m.test(text), 'the config file must not be listed as a file to read');
  },
};

'use strict';

// The listed files do not put a whole config.json on screen (#7417): it holds the search API keys. The workflows that
// read the whole config use `config-get --all`, which masks them; the command gates and the mempalace fragments neither
// open the file nor print it; forensics, whose report can become a GitHub issue, also removes keys from all of it.
// Only the files listed here are checked.

const WORKFLOWS = ['settings', 'settings-advanced', 'complete-milestone', 'transition'];
const COMMANDS = ['graphify', 'mempalace-capture', 'mempalace-recall'];
const FRAGMENTS = ['recall-discuss', 'capture-problems'];
const FORENSICS = 'gsd-core/workflows/forensics.md';
// A `cat` of the config path that is not piped into a filter prints the whole file.
const WHOLE_FILE_CAT = /^[ \t]*cat[ \t]+"\$\{?(?:GSD_)?CONFIG_PATH\}?"[ \t]*(?:2>\/dev\/null[ \t]*)?(?:\|\|.*)?$/m;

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
        .has(/gsd_run query config-get mempalace\b/, 'the config gate must read the setting through config-get')
        .satisfies((text) => !/Read `\.planning\/config\.json`/.test(text), 'the config file must not be opened to read the gate');
    }
    ctx.doc(FORENSICS)
      .has(/gsd_run query config-get --all\b/, 'the config must be read through config-get --all, which masks API keys')
      .has(/credentials from the whole report/, 'keys must be removed from the whole report, not one source of it')
      .satisfies((text) => !/^- `\{planning_root\}\/config\.json`/m.test(text), 'the config file must not be listed as a file to read');
  },
};

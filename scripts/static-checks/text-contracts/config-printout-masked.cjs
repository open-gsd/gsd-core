'use strict';

// No shipped instruction puts a whole config.json on screen (#7417): it holds the search API keys. The four workflows
// that read the whole config use `config-get --all`, which masks them, and the three command gates neither open the file
// with the Read tool nor print it.

const WORKFLOWS = ['settings', 'settings-advanced', 'complete-milestone', 'transition'];
const COMMANDS = ['graphify', 'mempalace-capture', 'mempalace-recall'];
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
  },
};

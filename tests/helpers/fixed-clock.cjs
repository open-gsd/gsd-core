'use strict';

// #7879: preloaded with `--require` so that two writers of one record stamp the same time.

const FIXED = Date.parse(process.env.FIXED_CLOCK_ISO);
const RealDate = Date;

global.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [FIXED]));
  }

  static now() {
    return FIXED;
  }
};

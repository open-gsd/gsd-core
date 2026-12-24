#!/usr/bin/env node
'use strict';

/** Stub: the export is not implemented yet (#7449). */
const headingSlug = () => '';
const convertPage = () => ({ content: '', title: '', anchors: [], violations: [] });
const planExport = () => ({ files: [], violations: [], tolerated: [] });

module.exports = { convertPage, headingSlug, planExport };

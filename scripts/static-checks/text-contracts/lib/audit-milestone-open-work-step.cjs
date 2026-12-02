'use strict';

// Step 5.6 (Open Work, #5482) of the audit-milestone workflow, read structurally from the workflow text: the one owner
// of its parse, shared by the text contract milestone-open-work-workflow-text and the tests that compare it with the CLI.
const path = require('node:path');
const yaml = require('js-yaml');
const LIB = path.join(__dirname, '..', '..', '..', '..', 'gsd-core', 'bin', 'lib');
const { collectSection, scanInlineCodeSpans } = require(path.join(LIB, 'markdown-sectionizer.cjs'));
const { splitLines } = require(path.join(LIB, 'text-lines.cjs'));

// The contents of the inline code spans of a text: the typed tokens (field, reason and command names) it names.
const codeSpans = (text) => scanInlineCodeSpans(text).map((span) => span.content);

const openWorkStep = (md) => collectSection(md, (h) => h.text.startsWith('5.6.'))?.body;

// The entry fields of the report schema: the keys of the `open_work` item in the step-6 YAML example, read by a YAML parser.
function openWorkYamlFields(md) {
  const lines = splitLines(collectSection(md, (h) => h.text.startsWith('6.'))?.body ?? '');
  const slot = lines.findIndex((l) => l.startsWith('  open_work:'));
  if (slot < 0) throw new Error('audit-milestone.md step 6 lacks an open_work list in its YAML example');
  const entry = [];
  for (let i = slot + 1; i < lines.length && lines[i].startsWith('    '); i++) entry.push(lines[i].slice('    '.length));
  return Object.keys(yaml.load(entry.join('\n'))[0]);
}

// The lines between <success_criteria> and </success_criteria> of the workflow.
function successCriteria(md) {
  const lines = splitLines(md);
  const open = lines.indexOf('<success_criteria>');
  const close = lines.indexOf('</success_criteria>');
  if (open < 0 || close < open) throw new Error('audit-milestone.md lacks a <success_criteria> block');
  return lines.slice(open + 1, close);
}

module.exports = { codeSpans, openWorkStep, openWorkYamlFields, successCriteria };

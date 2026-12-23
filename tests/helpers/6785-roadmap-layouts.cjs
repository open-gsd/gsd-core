'use strict';

/**
 * #6785 fixture renderer: one ROADMAP whose active milestone (v1.1) declares
 * `ids` as headings, checklist bullets, a table, or bullets plus headings, with
 * `## Phase Details` (for the non-heading forms) after a sibling v2.0 heading.
 */

function renderRoadmap(layout, ids, opts = {}) {
  const { sibling = true, retired = null, extraBullets = [], siblingBullets = [], fencedExample = null, inserted = null } = opts;
  const out = ['# Roadmap: Demo', '', '## Phases', '', '### 🚧 v1.1 Next (In Progress)', ''];
  const bullet = (id, name, struck) => (struck
    ? `- [x] ~~**Phase ${id}: ${name}**~~ - retired`
    : `- [ ] **Phase ${id}: ${name}${id === inserted ? ' (INSERTED)' : ''}** - declared`);
  if (layout === 'headings') {
    for (const id of ids) out.push(`#### Phase ${id}: P${id}`, '**Goal**: g', '');
  } else if (layout === 'checklist' || layout === 'mixed') {
    for (const id of ids) out.push(bullet(id, `P${id}`, id === retired));
    for (const b of extraBullets) out.push(`- [ ] **Phase ${b}** - extra`);
    if (fencedExample) out.push('', '```markdown', `- [ ] **Phase ${fencedExample}** - example`, '```');
    if (layout === 'mixed') for (const id of ids) out.push('', `#### Phase ${id}: P${id}`, '**Goal**: g');
  } else if (layout === 'table') {
    out.push('| Phase | Name | Status |', '|-------|------|--------|');
    for (const id of ids) out.push(`| ${id} | P${id} | Planned |`);
  }
  out.push('');
  if (sibling) {
    out.push('### 📋 v2.0 Later (Planned)', '');
    for (const b of siblingBullets) out.push(`- [ ] **Phase ${b}** - later`);
  }
  if (layout !== 'headings') {
    out.push('', '## Phase Details', '');
    for (const id of ids) out.push(`### Phase ${id}: P${id}`, '**Goal**: g', '');
  }
  return out.join('\n');
}

/**
 * Bracket-convention (ADR-612) twin: the active milestone declares `ids` as
 * `- [ ] **[GSD.01] NN: P**` bullets or `#### [GSD.01] NN: P` headings; the bullet
 * layout's detail headings sit after the sibling milestone heading.
 */
function renderBracketRoadmap(layout, ids) {
  const out = ['# Roadmap: Demo', '', '## Phases', '', '### 🚧 v1.1 Next (In Progress)', ''];
  for (const id of ids) out.push(layout === 'headings' ? `#### [GSD.01] ${id}: P${id}` : `- [ ] **[GSD.01] ${id}: P${id}**`, '');
  out.push('### 📋 v2.0 Later (Planned)', '');
  if (layout !== 'headings') {
    out.push('## Phase Details', '');
    for (const id of ids) out.push(`### [GSD.01] ${id}: P${id}`, '');
  }
  return out.join('\n');
}

module.exports = { renderRoadmap, renderBracketRoadmap };

'use strict';

/**
 * Property-based tests for smart-entry's `last_activity` staleness detection.
 *
 * Module: src/smart-entry.cts (built to gsd-core/bin/lib/smart-entry.cjs)
 * Exercised surface: detectSignals(cwd, now) -> { stale_activity, ... }
 *
 * These drive the REAL frontmatter -> fmScalar -> parseActivityTimestamp ->
 * staleActivity chain rather than the parser in isolation, because that whole
 * chain is where #2570 actually failed: the parser is private, and asserting on
 * detectSignals' typed result is the surface ADR-456's typed-surface mandate
 * asks for (never rendered text or source literals).
 *
 * Properties tested:
 *   (a) suffix-invariance — for ANY description suffix the template shape can
 *       produce, a last_activity older than IDLE_STALE_MS reads stale. The
 *       description must never change the parsed instant. This is #2570's
 *       invariant: pre-fix, Date.parse on the whole string returned NaN and
 *       staleActivity failed OPEN to false for every one of these inputs.
 *   (b) no false positives — the same generated suffixes on a RECENT date must
 *       still read not-stale, so (a) cannot be satisfied by a parser that
 *       simply reports everything stale.
 *   (c) total function — detectSignals never throws and stale_activity is
 *       always a boolean, for arbitrary junk in last_activity.
 *   (d) threshold-exactness — driven with a FULL ISO instant rather than a
 *       bare date, stale_activity equals `age > IDLE_STALE_MS` across the
 *       whole range. (a)/(b) deliberately skip the [24, 95]h band because a
 *       date-only value truncates to UTC midnight and cannot express limit±1;
 *       (d) closes that band, including 71/72/73h, against an exact oracle.
 *   (e) calendar validity — a shape-valid date whose day cannot exist never
 *       yields a timestamp. Date.parse rolls those FORWARD (2026-02-30 ->
 *       2026-03-02), so shape-only validation would propagate a wrong instant
 *       instead of failing safe (ADR-227).
 *
 * IDLE_STALE_MS is 72h (src/smart-entry.cts). The clock is injected, so these
 * never depend on wall time.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup, createTempProject } = require('./helpers.cjs');

const { detectSignals, classifyProject } = require('../gsd-core/bin/lib/smart-entry.cjs');
const { comparePhaseNum } = require('../gsd-core/bin/lib/phase-id.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

const FIXED_NOW = () => Date.parse('2026-08-01T00:00:00Z');
const HOUR_MS = 3600 * 1000;
/** Mirrors IDLE_STALE_MS (src/smart-entry.cts:121). The oracle for (d). */
const IDLE_STALE_MS = 72 * HOUR_MS;

/**
 * Shape-valid dates whose DAY cannot exist. All are in the past relative to
 * FIXED_NOW, so a rolled-forward parse would read stale=true — which is what
 * makes the property discriminating rather than vacuous.
 */
const IMPOSSIBLE_DAYS = [
  '2026-02-30',
  '2026-02-31',
  '2026-04-31',
  '2026-06-31',
  '2025-02-29', // 2025 is not a leap year
  '2025-11-31',
  '2024-04-31',
  '2023-06-31',
];

const created = [];

function makeProject(lastActivity) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-se-prop-'));
  created.push(tmpDir);
  fs.mkdirSync(path.join(tmpDir, '.planning', 'phases'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'STATE.md'),
    [
      '---',
      'gsd_state_version: 1.0',
      'status: executing',
      `last_activity: ${lastActivity}`,
      '---',
      '',
      '# Project State',
      '',
      'Phase: 3',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  return tmpDir;
}

afterEach(() => {
  while (created.length) {
    // helpers.cleanup carries the Windows-EBUSY retry budget; raw fs.rmSync in
    // a test is banned by local/no-raw-rmsync-in-tests.
    cleanup(created.pop());
  }
});

/** An ISO `YYYY-MM-DD` date a generated number of hours before FIXED_NOW. */
const dateOffsetHours = (hours) =>
  new Date(FIXED_NOW() - hours * HOUR_MS).toISOString().slice(0, 10);

/**
 * The description suffix `templates/state.md` prescribes: a separator (em dash
 * or hyphen, as both appear in the wild) followed by free text. Constrained to
 * the template's real shape — an unconstrained suffix could append a second
 * timestamp and legitimately change the parsed instant, which is not the
 * contract this asserts.
 */
const dashSuffix = fc
  .tuple(
    fc.constantFrom(' — ', ' - ', '  —  '),
    fc.string({ minLength: 1, maxLength: 60 }).filter((s) => !s.includes('\n')),
  )
  .map(([sep, text]) => `${sep}${text}`);

/**
 * #2571: the separators a hand edit uses WITHOUT the em dash — a bare space, a
 * tab, a colon. The pre-fix fallback guard failed open on any letter-leading
 * remainder, so these silently re-opened #2570 while the dash-only generator
 * above could not reach the shape. The description text is forced to lead with a
 * lowercase letter (`x`) so it is unambiguously a description and never a zone
 * designator — an all-caps leading run IS genuinely zone-ambiguous and correctly
 * fails open, which property (f) covers separately.
 */
const plainSeparatorSuffix = fc
  .tuple(
    fc.constantFrom(' ', '\t', ': '),
    fc.string({ minLength: 0, maxLength: 59 }).filter((s) => !s.includes('\n')),
  )
  .map(([sep, text]) => `${sep}x${text}`);

const descriptionSuffix = fc.oneof(dashSuffix, plainSeparatorSuffix);

describe('smart-entry stale_activity — properties (#2570)', () => {
  test('(a) a stale date reads stale regardless of the description suffix', () => {
    fc.assert(
      fc.property(
        // Strictly older than the 72h threshold, bounded so the date stays valid.
        fc.integer({ min: 96, max: 24 * 365 }),
        descriptionSuffix,
        (hoursAgo, suffix) => {
          const signals = detectSignals(
            stubProjectContext(makeProject(`${dateOffsetHours(hoursAgo)}${suffix}`)),
            FIXED_NOW,
          );
          assert.equal(
            signals.stale_activity,
            true,
            `last_activity ${hoursAgo}h old with a description suffix must read stale, not fail open`,
          );
        },
      ),
    );
  });

  test('(b) a recent date reads not-stale regardless of the description suffix', () => {
    fc.assert(
      fc.property(
        // Same calendar day as FIXED_NOW, so the date-only value is < 72h old
        // even after truncation to midnight.
        fc.integer({ min: 0, max: 23 }),
        descriptionSuffix,
        (hoursAgo, suffix) => {
          const signals = detectSignals(
            stubProjectContext(makeProject(`${dateOffsetHours(hoursAgo)}${suffix}`)),
            FIXED_NOW,
          );
          assert.equal(
            signals.stale_activity,
            false,
            'a same-day last_activity must not be reported stale',
          );
        },
      ),
    );
  });

  // #2571: a NAMED timezone (GMT/EST/...) is not captured by ISO_LEADING_RE's
  // offset group, so with a description suffix it lands in the un-reconstructable
  // remainder and drives the fallback branch. The fix fails open to not-stale
  // rather than reconstruct a host-dependent local instant. min age = 1 week so
  // a ±14h zone error can never cross the 72h boundary on any host — the pre-fix
  // reconstruction reads stale=true everywhere, making this fail-first.
  const namedZone = fc.constantFrom('GMT', 'UTC', 'EST', 'CST', 'PST', 'CET', 'IST', 'JST');
  test('(f) a named zone + description suffix fails open to not-stale for any zone/age', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 24 * 7, max: 24 * 365 }),
        fc.integer({ min: 0, max: 23 }),
        namedZone,
        descriptionSuffix,
        (hoursAgo, hod, zone, suffix) => {
          const hh = String(hod).padStart(2, '0');
          const value = `${dateOffsetHours(hoursAgo)}T${hh}:30:00 ${zone}${suffix}`;
          const signals = detectSignals(stubProjectContext(makeProject(value)), FIXED_NOW);
          assert.equal(
            typeof signals.stale_activity,
            'boolean',
            'must stay total for zone-designator inputs',
          );
          assert.equal(
            signals.stale_activity,
            false,
            `a named zone (${zone}) the reconstruction cannot preserve must fail open to ` +
              `not-stale, never a host-dependent wrong instant (value: ${value})`,
          );
        },
      ),
    );
  });

  test('(c) arbitrary last_activity never throws; stale_activity stays a boolean', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 80 }).filter((s) => !s.includes('\n')),
        (junk) => {
          const signals = detectSignals(stubProjectContext(makeProject(junk)), FIXED_NOW);
          assert.equal(
            typeof signals.stale_activity,
            'boolean',
            'stale_activity must remain a boolean for unparseable input',
          );
        },
      ),
    );
  });

  test('(d) with an exact instant, stale_activity tracks the 72h threshold across the whole range', () => {
    fc.assert(
      fc.property(
        // The FULL range, including the [24, 95]h band (a) and (b) skip and the
        // limit itself. Properties (a)/(b) use bare dates, which truncate to UTC
        // midnight and so cannot address the threshold; a full ISO instant can.
        fc.integer({ min: 0, max: 24 * 365 }),
        descriptionSuffix,
        (hoursAgo, suffix) => {
          const instant = new Date(FIXED_NOW() - hoursAgo * HOUR_MS).toISOString();
          const signals = detectSignals(stubProjectContext(makeProject(`${instant}${suffix}`)), FIXED_NOW);
          assert.equal(
            signals.stale_activity,
            hoursAgo * HOUR_MS > IDLE_STALE_MS,
            `an instant ${hoursAgo}h old must read stale=${hoursAgo * HOUR_MS > IDLE_STALE_MS} ` +
              'against the strict 72h comparison',
          );
        },
      ),
    );
  });

  test('(e) an impossible calendar date never yields a timestamp', () => {
    fc.assert(
      fc.property(
        // Day-in-month overflows only: a shape-valid date whose day cannot
        // exist. Date.parse rolls these FORWARD, so a shape-only guard would
        // substitute a real — and wrong — instant instead of failing safe.
        fc.constantFrom(...IMPOSSIBLE_DAYS),
        descriptionSuffix,
        (date, suffix) => {
          const signals = detectSignals(stubProjectContext(makeProject(`${date}${suffix}`)), FIXED_NOW);
          assert.equal(
            signals.stale_activity,
            false,
            `${date} does not exist; it must coerce to the safe default, not roll forward`,
          );
        },
      ),
    );
  });
});

// #5228: whatever phase numbers a milestone continues from, the printed ordinal is the phase's
// 1-based position in that milestone, so it always lies in [1, total].
describe('smart-entry: phase ordinal property (#5228)', () => {
  test('property: the ordinal is the 1-based position and never exceeds the total', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 1, max: 12 }),
        fc.nat({ max: 11 }),
        (start, count, offset) => {
          const at = offset % count;
          const ids = Array.from({ length: count }, (_, i) => start + i);
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-ordinal-'));
          try {
            fs.mkdirSync(path.join(dir, '.planning'));
            fs.writeFileSync(
              path.join(dir, '.planning', 'ROADMAP.md'),
              `# Roadmap\n\n${ids.map((n) => `### Phase ${n}: Work\n\nGoal.\n`).join('\n')}`,
            );
            fs.writeFileSync(
              path.join(dir, '.planning', 'STATE.md'),
              `---\nstatus: planning\ncurrent_phase: ${ids[at]}\ntotal_phases: ${count}\n---\n\n# State\n`,
            );
            const { summary } = classifyProject(stubProjectContext(dir));
            assert.equal(summary, `Phase ${at + 1} of ${count} — needs a plan`);
          } finally {
            cleanup(dir);
          }
        },
      ),
    );
  });
});

// #4890 applies only when the active roadmap supplies a count. Without one,
// the issue explicitly requires the original STATE.md pair, even if that pair
// looks impossible. The generator keeps the current phase outside the table's
// local 1..total IDs so the ordinal branch cannot hide a mixed-scope fallback.
describe('smart-entry: mixed-scope summary property (#4890)', () => {
  test('a global phase beyond the roadmap total is never printed as a raw ratio', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 40 }),
        fc.constantFrom('', 'A', '.1'),
        fc.constantFrom('planning', 'executing', 'verifying'),
        fc.nat({ max: 12 }),
        (total, extra, suffix, status, doneCandidate) => {
          const phase = `${total + extra}${suffix}`;
          const done = Math.min(doneCandidate, total - 1);
          const rows = Array.from({ length: total }, (_, i) =>
            `| ${i + 1} | 0/1 | ${i < done ? 'Complete' : 'In Progress'} | |`);
          const dir = createTempProject('gsd-summary-prop-');
          created.push(dir);
          fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'),
            `---\nstatus: ${status}\ncurrent_phase: ${phase}\ntotal_phases: ${total}\n---\n\n# State\n`);
          fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), [
            '# Roadmap', '', '## Milestone v1.0', '', '## Progress', '',
            '| Phase | Plans Complete | Status | Completed |',
            '|-------|---------------|--------|-----------|',
            ...rows,
          ].join('\n'));
          const result = classifyProject(stubProjectContext(dir));
          assert.equal(result.signals.roadmap_total_phases, total);
          assert.ok(comparePhaseNum(phase, total) > 0);
          assert.ok(result.summary.startsWith(`Phase ${phase} (`), result.summary);
          for (const match of result.summary.matchAll(/\bPhase ([\d.A-Z]+) of (\d+)\b/g)) {
            assert.ok(comparePhaseNum(match[1], match[2]) <= 0, result.summary);
          }
        },
      ),
    );
  });
});

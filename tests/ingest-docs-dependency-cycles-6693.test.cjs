// allow-test-rule: source-text-is-the-product (#6693)
// The contract rows read agents/gsd-doc-{classifier,synthesizer}[.compact].md,
// whose deployed text IS what the runtime loads; every other row runs the
// pure function or the real `query ingest-docs.cycle-check` CLI.

/**
 * Ingest-docs dependency cycles (#6693).
 *
 * An index page that links to each section, where every section links back,
 * used to form two-document cycles in the `cross_refs` graph. Each one was an
 * unresolved blocker and stopped the run. The blocking graph is now built from
 * the classifier's `depends_on` only, and the cycle search is code
 * (src/ingest-docs.cts), not a DFS the synthesizer performs in prose.
 */

const { describe, test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdToolsCaptured, createTempDir, cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { findDependencyCycles, isCaseInsensitiveDirectory } = require('../gsd-core/bin/lib/ingest-docs.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..');
const AGENTS = path.join(ROOT, 'agents');

const tmpDirs = [];
afterEach(() => {
  while (tmpDirs.length > 0) cleanup(tmpDirs.pop());
});

/** A classifications directory holding one `<n>.json` per entry of `docs`. */
function classificationsDir(docs) {
  const dir = createTempDir('gsd-ingest-cycles-');
  tmpDirs.push(dir);
  docs.forEach((doc, i) => {
    fs.writeFileSync(path.join(dir, `c${String(i).padStart(3, '0')}.json`), typeof doc === 'string' ? doc : JSON.stringify(doc));
  });
  return dir;
}

function doc(sourcePath, { crossRefs = [], dependsOn } = {}) {
  const out = { source_path: sourcePath, type: 'DOC', cross_refs: crossRefs };
  if (dependsOn !== undefined) out.depends_on = dependsOn;
  return out;
}

/** Runs the real query through the CLI dispatcher and parses its JSON. */
function cycleCheck(dir, { cwd = dir, extra = [] } = {}) {
  const result = runGsdToolsCaptured(['query', 'ingest-docs.cycle-check', '--dir', dir, ...extra], cwd);
  return { ...result, json: result.stdout.trim() === '' ? null : JSON.parse(result.stdout) };
}

const NO_CYCLES = { cycles: [], cyclic: [], depth_exceeded: false, max_depth: 50 };

/** Index page plus three sections, each linking back to the index (navigation only). */
function navigationSet() {
  const sections = ['notes/s1.md', 'notes/s2.md', 'notes/s3.md'];
  return [
    doc('notes/index.md', { crossRefs: sections, dependsOn: [] }),
    ...sections.map((s) => doc(s, { crossRefs: ['notes/index.md'], dependsOn: [] })),
  ];
}

describe('ingest-docs.cycle-check: navigation links are not cycles (#6693)', () => {
  test('an index and its sections linking to each other through cross_refs only report no cycle', () => {
    const result = cycleCheck(classificationsDir(navigationSet()));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json, NO_CYCLES);
  });

  test('two ADRs that each depend on the other are one cycle', () => {
    const adrs = [
      doc('notes/adr/a.md', { crossRefs: ['notes/adr/b.md'], dependsOn: ['notes/adr/b.md'] }),
      doc('notes/adr/b.md', { crossRefs: ['notes/adr/a.md'], dependsOn: ['notes/adr/a.md'] }),
    ];
    const result = cycleCheck(classificationsDir(adrs));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json, {
      cycles: [['notes/adr/a.md', 'notes/adr/b.md']],
      cyclic: ['notes/adr/a.md', 'notes/adr/b.md'],
      depth_exceeded: false,
      max_depth: 50,
    });
  });

  test('a navigation set beside a real ADR cycle: only the ADR pair is cyclic', () => {
    const adrs = [
      doc('notes/adr/a.md', { crossRefs: ['notes/adr/b.md'], dependsOn: ['notes/adr/b.md'] }),
      doc('notes/adr/b.md', { crossRefs: ['notes/adr/a.md'], dependsOn: ['notes/adr/a.md'] }),
    ];
    const result = cycleCheck(classificationsDir([...navigationSet(), ...adrs]));
    assert.deepEqual(result.json.cyclic, ['notes/adr/a.md', 'notes/adr/b.md']);
    assert.deepEqual(result.json.cycles, [['notes/adr/a.md', 'notes/adr/b.md']]);
  });

  test('a three-document cycle is reported whole; a document that only depends on it is not cyclic', () => {
    const docs = [
      doc('a.md', { dependsOn: ['b.md'] }),
      doc('b.md', { dependsOn: ['c.md'] }),
      doc('c.md', { dependsOn: ['a.md'] }),
      doc('d.md', { dependsOn: ['a.md'] }),
    ];
    const result = cycleCheck(classificationsDir(docs));
    assert.deepEqual(result.json.cycles, [['a.md', 'b.md', 'c.md']]);
    assert.deepEqual(result.json.cyclic, ['a.md', 'b.md', 'c.md']);
  });

  test('a document that depends on itself is a cycle of one', () => {
    const result = cycleCheck(classificationsDir([doc('a.md', { dependsOn: ['a.md'] }), doc('b.md', { dependsOn: [] })]));
    assert.deepEqual(result.json.cycles, [['a.md']]);
    assert.deepEqual(result.json.cyclic, ['a.md']);
  });
});

describe('ingest-docs.cycle-check: lenient input, normalised once (#6693)', () => {
  test('a depends_on that is missing, null, a string or holds non-strings adds no edge and does not throw', () => {
    const docs = [
      doc('a.md', { crossRefs: ['b.md'] }),
      { source_path: 'b.md', cross_refs: ['a.md'], depends_on: null },
      { source_path: 'c.md', depends_on: 'a.md' },
      { source_path: 'd.md', depends_on: [1, null, {}, ['a.md'], '', '   '] },
      { source_path: 'e.md', depends_on: { 0: 'a.md' } },
    ];
    const result = cycleCheck(classificationsDir(docs));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json, NO_CYCLES);
  });

  test('a depends_on path that is not a classified source_path is dropped', () => {
    const docs = [
      doc('a.md', { dependsOn: ['missing.md', 'b.md'] }),
      doc('b.md', { dependsOn: ['also-missing.md'] }),
    ];
    assert.deepEqual(cycleCheck(classificationsDir(docs)).json, NO_CYCLES);
  });

  test('relative and as-written path forms name the same document as source_path', () => {
    const docs = [
      doc('./notes/a.md', { dependsOn: ['notes//b.md'] }),
      doc('notes/b.md', { dependsOn: ['./notes/../notes/a.md#why'] }),
    ];
    const result = cycleCheck(classificationsDir(docs));
    assert.deepEqual(result.json.cycles, [['notes/a.md', 'notes/b.md']]);
  });

  test('absolute source_path with depends_on as written in the doc (sibling and ./ forms) is one cycle', () => {
    const docs = [
      doc('/proj/notes/adr/0001-a.md', { crossRefs: ['0002-b.md'], dependsOn: ['0002-b.md'] }),
      doc('/proj/notes/adr/0002-b.md', { crossRefs: ['./0001-a.md'], dependsOn: ['./0001-a.md'] }),
    ];
    const result = cycleCheck(classificationsDir(docs));
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, [['/proj/notes/adr/0001-a.md', '/proj/notes/adr/0002-b.md']]);
  });

  test('doc-relative ../ depends_on against relative and absolute source_paths is one cycle', () => {
    for (const root of ['', '/proj/']) {
      const docs = [
        doc(`${root}notes/adr/1.md`, { dependsOn: ['../prd/x.md#why'] }),
        doc(`${root}notes/prd/x.md`, { dependsOn: ['../adr/1.md'] }),
      ];
      const result = cycleCheck(classificationsDir(docs));
      assert.deepEqual(result.json.cycles, [[`${root}notes/adr/1.md`, `${root}notes/prd/x.md`]]);
    }
  });

  test('a depends_on that is doc-relative wins over the same text read from the root', () => {
    const docs = [
      doc('notes/a.md', { dependsOn: ['b.md'] }),
      doc('notes/b.md', { dependsOn: [] }),
      doc('b.md', { dependsOn: ['notes/a.md'] }),
    ];
    assert.deepEqual(cycleCheck(classificationsDir(docs)).json, NO_CYCLES);
  });

  test('Windows separators in source_path and depends_on name the same documents', () => {
    const docs = [
      doc('notes\\adr\\a.md', { dependsOn: ['..\\adr\\b.md'] }),
      doc('notes/adr/b.md', { dependsOn: ['a.md'] }),
    ];
    assert.deepEqual(cycleCheck(classificationsDir(docs)).json.cycles, [['notes/adr/a.md', 'notes/adr/b.md']]);
  });

  test('a file in the directory that is not an object or has no source_path is ignored', () => {
    const docs = [doc('a.md', { dependsOn: ['a.md'] }), '[1, 2]', '"text"', '{"depends_on": ["a.md"]}', 'null'];
    assert.deepEqual(cycleCheck(classificationsDir(docs)).json.cycles, [['a.md']]);
  });
});

describe('ingest-docs.cycle-check: depth cap at limit-1, limit and limit+1 (#6693)', () => {
  /** doc001 -> doc002 -> ... -> docN: a chain of `length` documents. */
  function chain(length) {
    return Array.from({ length }, (_, i) => {
      const name = (n) => `notes/doc${String(n).padStart(3, '0')}.md`;
      return doc(name(i + 1), { dependsOn: i + 1 < length ? [name(i + 2)] : [] });
    });
  }

  for (const [length, exceeded] of [[49, false], [50, false], [51, true]]) {
    test(`a chain of ${length} documents sets depth_exceeded=${exceeded}`, () => {
      const result = cycleCheck(classificationsDir(chain(length)));
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.json, { cycles: [], cyclic: [], depth_exceeded: exceeded, max_depth: 50 });
    });
  }

  test('a cycle beside a chain over the cap is still reported with depth_exceeded', () => {
    const docs = [...chain(51), doc('notes/z.md', { dependsOn: ['notes/z2.md'] }), doc('notes/z2.md', { dependsOn: ['notes/z.md'] })];
    const result = cycleCheck(classificationsDir(docs));
    assert.deepEqual(result.json, { cycles: [['notes/z.md', 'notes/z2.md']], cyclic: ['notes/z.md', 'notes/z2.md'], depth_exceeded: true, max_depth: 50 });
  });

  for (const [size, exceeded] of [[50, false], [51, true]]) {
    test(`a ring of ${size} documents is one cycle with depth_exceeded=${exceeded}`, () => {
      const name = (i) => `ring/r${String(i).padStart(3, '0')}.md`;
      const ring = Array.from({ length: size }, (_, i) => doc(name(i), { dependsOn: [name((i + 1) % size)] }));
      const result = findDependencyCycles(ring);
      assert.equal(result.depth_exceeded, exceeded);
      assert.equal(result.cycles.length, 1);
      assert.equal(result.cycles[0].length, size);
    });
  }

  /**
   * root -> hub and root -> c01; hub -> d01..d40; c01 -> ... -> c30 -> hub. The longest
   * path is root, c01..c30, hub, d01..d40 = 72 documents whatever the hub is called.
   */
  function hubGraph(hub) {
    const name = (prefix, n) => `notes/${prefix}${String(n).padStart(2, '0')}.md`;
    const docs = [doc('notes/m-root.md', { dependsOn: [hub, name('m-c', 1)] }), doc(hub, { dependsOn: [name('m-d', 1)] })];
    for (let i = 1; i <= 40; i++) docs.push(doc(name('m-d', i), { dependsOn: i < 40 ? [name('m-d', i + 1)] : [] }));
    for (let i = 1; i <= 30; i++) docs.push(doc(name('m-c', i), { dependsOn: [i < 30 ? name('m-c', i + 1) : hub] }));
    return docs;
  }

  test('the depth verdict does not change when the shared document is renamed', () => {
    const verdicts = ['notes/a-hub.md', 'notes/m-hub.md', 'notes/zz-hub.md'].map((hub) => findDependencyCycles(hubGraph(hub)));
    for (const verdict of verdicts) assert.deepEqual(verdict, { cycles: [], cyclic: [], depth_exceeded: true, max_depth: 50 });
  });

  test('the longest path counts every document of a cycle on it', () => {
    // a 30-document ring between two 15-document chains: 60 documents on one path.
    const ring = Array.from({ length: 30 }, (_, i) => doc(`ring${String(i).padStart(2, '0')}.md`, { dependsOn: [`ring${String((i + 1) % 30).padStart(2, '0')}.md`] }));
    const head = Array.from({ length: 15 }, (_, i) => doc(`head${String(i).padStart(2, '0')}.md`, { dependsOn: [i < 14 ? `head${String(i + 1).padStart(2, '0')}.md` : 'ring00.md'] }));
    const tail = Array.from({ length: 15 }, (_, i) => doc(`tail${String(i).padStart(2, '0')}.md`, { dependsOn: i < 14 ? [`tail${String(i + 1).padStart(2, '0')}.md`] : [] }));
    ring[5] = doc('ring05.md', { dependsOn: ['ring06.md', 'tail00.md'] });
    assert.equal(findDependencyCycles([...head, ...ring, ...tail]).depth_exceeded, true);
    assert.equal(findDependencyCycles([...head, ...ring, ...tail], { maxDepth: 60 }).depth_exceeded, false);
    assert.equal(findDependencyCycles([...head, ...ring, ...tail], { maxDepth: 60 }).cycles.length, 1);
  });

  test('the depth is taken from the function option as well as the default', () => {
    const three = chain(3);
    assert.equal(findDependencyCycles(three, { maxDepth: 3 }).depth_exceeded, false);
    assert.equal(findDependencyCycles(three, { maxDepth: 2 }).depth_exceeded, true);
  });
});

describe('ingest-docs.cycle-check: failures are results, not stack traces (#6693)', () => {
  test('a malformed JSON file is refused through error() alone: stderr message, no stdout payload, non-zero exit', () => {
    const dir = classificationsDir([doc('a.md'), '{ not json']);
    const result = cycleCheck(dir);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /cannot parse classification .*c001\.json/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  });

  test('a missing directory is refused through error() alone', () => {
    const dir = classificationsDir([]);
    // The missing directory is the argument the command reads; the process runs from the real one.
    const result = cycleCheck(path.join(dir, 'does-not-exist'), { cwd: dir });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /cannot read classifications directory/);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  });

  test('a symlinked classification file is refused, even when it points at a valid one', () => {
    const dir = classificationsDir([doc('a.md')]);
    const outside = classificationsDir([doc('b.md')]);
    fs.symlinkSync(path.join(outside, 'c000.json'), path.join(dir, 'c001.json'));
    const result = cycleCheck(dir);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /refusing classification .*c001\.json: it is a symbolic link/);
  });

  for (const [label, extra, refused] of [['limit-1', -1, false], ['limit', 0, false], ['limit+1', 1, true]]) {
    test(`a classification file of MAX_CLASSIFICATION_BYTES ${label} bytes is ${refused ? 'refused' : 'read'}`, () => {
      const { MAX_CLASSIFICATION_BYTES } = require('../gsd-core/bin/lib/ingest-docs.cjs');
      const head = '{"source_path":"a.md","depends_on":[],"pad":"';
      const tail = '"}';
      const pad = 'x'.repeat(MAX_CLASSIFICATION_BYTES + extra - head.length - tail.length);
      const dir = classificationsDir([head + pad + tail]);
      assert.equal(fs.statSync(path.join(dir, 'c000.json')).size, MAX_CLASSIFICATION_BYTES + extra);
      const result = cycleCheck(dir);
      if (refused) {
        assert.notEqual(result.exitCode, 0);
        assert.match(result.stderr, /refusing classification .*c000\.json: .* exceeds the \d+-byte limit/);
      } else {
        assert.equal(result.exitCode, 0);
        assert.deepEqual(result.json, NO_CYCLES);
      }
    });
  }

  test('a missing --dir is a usage error', () => {
    const dir = classificationsDir([]);
    const result = runGsdToolsCaptured(['query', 'ingest-docs.cycle-check'], dir);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /--dir/);
  });

  test('an unknown ingest-docs subcommand is refused', () => {
    const dir = classificationsDir([]);
    const result = runGsdToolsCaptured(['query', 'ingest-docs.nope', '--dir', dir], dir);
    assert.notEqual(result.exitCode, 0);
  });

  test('the pure function never throws on a non-array input', () => {
    for (const input of [undefined, null, 'x', 7, {}]) {
      assert.deepEqual(findDependencyCycles(input), NO_CYCLES);
    }
  });
});

// ─── Property: result == reference SCC over depends_on; navigation edges never matter ───

/**
 * Reference oracle, written independently of src/ingest-docs.cts: Tarjan's
 * strongly connected components over integer vertices. A cycle is an SCC of
 * more than one vertex or a vertex with a self-loop.
 */
function referenceCycles(n, edges) {
  const adjacency = Array.from({ length: n }, () => []);
  for (const [from, to] of edges) adjacency[from].push(to);
  const order = new Array(n).fill(-1);
  const low = new Array(n).fill(0);
  const open = new Array(n).fill(false);
  const stack = [];
  const sccs = [];
  let next = 0;
  function strong(v) {
    order[v] = low[v] = next++;
    stack.push(v);
    open[v] = true;
    for (const w of adjacency[v]) {
      if (order[w] === -1) {
        strong(w);
        low[v] = Math.min(low[v], low[w]);
      } else if (open[w]) {
        low[v] = Math.min(low[v], order[w]);
      }
    }
    if (low[v] === order[v]) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        open[w] = false;
        scc.push(w);
      } while (w !== v);
      sccs.push(scc);
    }
  }
  for (let v = 0; v < n; v++) if (order[v] === -1) strong(v);
  const selfLoop = (v) => adjacency[v].includes(v);
  return sccs
    .filter((scc) => scc.length > 1 || selfLoop(scc[0]))
    .map((scc) => scc.map((v) => `notes/n${v}.md`).sort())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

describe('ingest-docs.cycle-check: property (#6693)', () => {
  // n documents; `dep` and `nav` are independent edge sets over them.
  const graphArb = fc.integer({ min: 0, max: 8 }).chain((n) => {
    const vertex = fc.integer({ min: 0, max: Math.max(n - 1, 0) });
    const edges = n === 0 ? fc.constant([]) : fc.uniqueArray(fc.tuple(vertex, vertex), { maxLength: 24, selector: ([a, b]) => `${a}>${b}` });
    return fc.tuple(fc.constant(n), edges, edges, fc.boolean());
  });

  /** Classifications for `n` docs: depends_on = `dep`, cross_refs = `dep` plus `nav`. */
  function build(n, dep, nav, dotted) {
    const name = (v) => `notes/n${v}.md`;
    const ref = (v) => (dotted ? `./${name(v)}` : name(v));
    return Array.from({ length: n }, (_, v) => {
      const deps = dep.filter(([from]) => from === v).map(([, to]) => ref(to));
      const navs = nav.filter(([from]) => from === v).map(([, to]) => ref(to));
      return { source_path: name(v), cross_refs: [...deps, ...navs], depends_on: deps };
    });
  }

  test('the cyclic sets equal the strongly connected components of the depends_on graph', () => {
    fc.assert(
      fc.property(graphArb, ([n, dep, nav, dotted]) => {
        const result = findDependencyCycles(build(n, dep, nav, dotted));
        const expected = referenceCycles(n, dep);
        assert.deepEqual(result.cycles, expected);
        assert.deepEqual(result.cyclic, expected.flat().sort());
        assert.equal(result.depth_exceeded, false);
      }),
    );
  });

  test('absolute source paths: every depends_on form (doc-relative, project-root, leading slash, absolute) gives the same cycles', () => {
    const formArb = fc.constantFrom('doc-relative', 'project-root', 'leading-slash', 'absolute');
    fc.assert(
      fc.property(graphArb, formArb, ([n, dep, nav, dotted], form) => {
        const absName = (v) => `/proj/notes/n${v}.md`;
        const ref = (v) => {
          if (form === 'doc-relative') return dotted ? `./n${v}.md` : `n${v}.md`;
          if (form === 'project-root') return `notes/n${v}.md`;
          if (form === 'leading-slash') return `/notes/n${v}.md`;
          return absName(v);
        };
        const docs = Array.from({ length: n }, (_, v) => ({
          source_path: absName(v),
          cross_refs: nav.filter(([from]) => from === v).map(([, to]) => ref(to)),
          depends_on: dep.filter(([from]) => from === v).map(([, to]) => ref(to)),
        }));
        const expected = referenceCycles(n, dep).map((set) => set.map((name) => `/proj/${name}`));
        const result = findDependencyCycles(docs, { root: '/proj' });
        assert.deepEqual(result.cycles, expected);
        assert.equal(result.depth_exceeded, false);
      }),
    );
  });

  test('adding only cross_refs-only edges never changes the result', () => {
    fc.assert(
      fc.property(graphArb, ([n, dep, nav, dotted]) => {
        const withNavigation = findDependencyCycles(build(n, dep, nav, dotted));
        const withoutNavigation = findDependencyCycles(build(n, dep, [], dotted));
        assert.deepEqual(withNavigation, withoutNavigation);
      }),
    );
  });

  test('the result does not depend on the order of the classifications', () => {
    fc.assert(
      fc.property(graphArb, fc.infiniteStream(fc.nat()), ([n, dep, nav, dotted], stream) => {
        const docs = build(n, dep, nav, dotted);
        // Fisher-Yates, driven by the seeded stream: every permutation is reachable.
        const shuffled = [...docs];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = stream.next().value % (i + 1);
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        assert.deepEqual(findDependencyCycles(shuffled), findDependencyCycles(docs));
      }),
    );
  });
});

describe('ingest-docs.cycle-check: absolute source paths and project-root entries (#6693)', () => {
  const ROOT_DIR = '/proj';
  const pair = (aDeps, bDeps) => [
    doc('/proj/specs/adr/1.md', { dependsOn: aDeps }),
    doc('/proj/specs/adr/2.md', { dependsOn: bDeps }),
  ];
  const CYCLE = [['/proj/specs/adr/1.md', '/proj/specs/adr/2.md']];
  const forms = [
    ['doc-relative sibling', ['2.md'], ['1.md']],
    ['doc-relative ./', ['./2.md'], ['./1.md']],
    ['doc-relative ../', ['../adr/2.md'], ['../adr/1.md']],
    ['project-root relative', ['specs/adr/2.md'], ['specs/adr/1.md']],
    ['leading slash project-root', ['/specs/adr/2.md'], ['/specs/adr/1.md']],
    ['absolute as written', ['/proj/specs/adr/2.md'], ['/proj/specs/adr/1.md']],
    ['project-root with fragment', ['specs/adr/2.md#why'], ['/specs/adr/1.md#why']],
  ];
  for (const [label, a, b] of forms) {
    test(`a mutual dependency written as ${label} is one cycle`, () => {
      assert.deepEqual(findDependencyCycles(pair(a, b), { root: ROOT_DIR }).cycles, CYCLE);
    });
  }

  test('a leading-slash project-root entry names a relative source_path, with no root, an empty root and a root', () => {
    const relative = [
      doc('specs/adr/1.md', { dependsOn: ['specs/adr/2.md'] }),
      doc('specs/adr/2.md', { dependsOn: ['/specs/adr/1.md'] }),
    ];
    const expected = [['specs/adr/1.md', 'specs/adr/2.md']];
    assert.deepEqual(findDependencyCycles(relative).cycles, expected);
    assert.deepEqual(findDependencyCycles(relative, { root: '' }).cycles, expected);
    assert.deepEqual(findDependencyCycles(relative, { root: ROOT_DIR }).cycles, expected);
  });

  test('absolute source paths with leading-slash entries are still one cycle, reported once', () => {
    const result = findDependencyCycles(pair(['/specs/adr/2.md'], ['/specs/adr/1.md']), { root: ROOT_DIR });
    assert.deepEqual(result.cycles, CYCLE);
    assert.deepEqual(result.cyclic, CYCLE[0]);
  });

  test('project-root entries need the root: without it they name nothing', () => {
    assert.deepEqual(findDependencyCycles(pair(['specs/adr/2.md'], ['specs/adr/1.md'])).cycles, []);
  });

  test('a root with a trailing slash or backslashes is the same root', () => {
    assert.deepEqual(findDependencyCycles(pair(['specs/adr/2.md'], ['/specs/adr/1.md']), { root: '/proj/' }).cycles, CYCLE);
    assert.deepEqual(findDependencyCycles(pair(['specs/adr/2.md'], ['/specs/adr/1.md']), { root: '\\proj' }).cycles, CYCLE);
  });

  test('a leading-slash entry that climbs above the root names nothing as a project-root path: relative sources, and absolute sources under a root that is not the entry', () => {
    const relative = [
      doc('c.md', { dependsOn: ['/../specs/a.md'] }),
      doc('specs/a.md', { dependsOn: ['/c.md'] }),
    ];
    assert.deepEqual(findDependencyCycles(relative, { root: ROOT_DIR }).cycles, []);
    assert.deepEqual(findDependencyCycles(relative).cycles, []);
    const absolute = [
      doc('/proj/c.md', { dependsOn: ['/../specs/a.md'] }),
      doc('/proj/specs/a.md', { dependsOn: ['/c.md'] }),
    ];
    assert.deepEqual(findDependencyCycles(absolute, { root: ROOT_DIR }).cycles, []);
  });

  test('read as written, a leading-slash entry that climbs is a filesystem-absolute path and matches an absolute source_path', () => {
    const nested = [
      doc('/w/proj/c.md', { dependsOn: ['/../w/proj/specs/a.md'] }),
      doc('/w/proj/specs/a.md', { dependsOn: ['/w/proj/c.md'] }),
    ];
    assert.deepEqual(findDependencyCycles(nested, { root: '/w/proj' }).cycles, [['/w/proj/c.md', '/w/proj/specs/a.md']]);
    const noRoot = [
      doc('/c.md', { dependsOn: ['/../specs/a.md'] }),
      doc('/specs/a.md', { dependsOn: ['/c.md'] }),
    ];
    assert.deepEqual(findDependencyCycles(noRoot).cycles, [['/c.md', '/specs/a.md']]);
    assert.deepEqual(findDependencyCycles(noRoot, { root: '' }).cycles, [['/c.md', '/specs/a.md']]);
  });

  for (const [label, entry] of [['?query', 'specs/adr/2.md?plain=1'], ['?query#fragment', 'specs/adr/2.md?plain=1#why'], ['#fragment?query', 'specs/adr/2.md#why?plain=1'], ['leading-slash ?query', '/specs/adr/2.md?plain=1']]) {
    test(`a ${label} on a depends_on entry is dropped, so the edge forms`, () => {
      assert.deepEqual(findDependencyCycles(pair([entry], ['/specs/adr/1.md']), { root: ROOT_DIR }).cycles, CYCLE);
    });
  }

  for (const [label, name] of [['#', 'c#.md'], ['?', 'a?b.md']]) {
    test(`a real filename containing "${label}" is matched as written, so its edge forms`, () => {
      const docs = [
        doc(`adr/${name}`, { dependsOn: ['x.md'] }),
        doc('adr/x.md', { dependsOn: [name] }),
      ];
      assert.deepEqual(findDependencyCycles(docs).cycles, [[`adr/${name}`, 'adr/x.md']]);
    });
  }

  test('a raw entry matched in a later tier beats a stripped form matched in an earlier tier', () => {
    const docs = [
      doc('/p/adr/adr/c'),
      doc('/p/adr/c#.md', { dependsOn: ['adr/x.md'] }),
      doc('/p/adr/x.md', { dependsOn: ['adr/c#.md'] }),
    ];
    assert.deepEqual(findDependencyCycles(docs, { root: '/p' }).cycles, [['/p/adr/c#.md', '/p/adr/x.md']]);
  });

  test('a leading-slash entry that stays inside the root through a ".." still matches', () => {
    const relative = [
      doc('c.md', { dependsOn: ['/specs/../specs/a.md'] }),
      doc('specs/a.md', { dependsOn: ['/c.md'] }),
    ];
    const expected = [['c.md', 'specs/a.md']];
    assert.deepEqual(findDependencyCycles(relative, { root: ROOT_DIR }).cycles, expected);
    assert.deepEqual(findDependencyCycles(relative).cycles, expected);
    const absolute = [
      doc('/proj/c.md', { dependsOn: ['/specs/../specs/a.md'] }),
      doc('/proj/specs/a.md', { dependsOn: ['/c.md'] }),
    ];
    assert.deepEqual(findDependencyCycles(absolute, { root: ROOT_DIR }).cycles, [['/proj/c.md', '/proj/specs/a.md']]);
  });

  /** A project with `.planning/`, a nested `sub/dir/` and classifications that depend on each other by project-root entries. */
  function rootedProject() {
    const project = fs.realpathSync(createTempDir('gsd-ingest-root-'));
    tmpDirs.push(project);
    fs.mkdirSync(path.join(project, '.planning', 'intel', 'classifications'), { recursive: true });
    fs.mkdirSync(path.join(project, 'sub', 'dir'), { recursive: true });
    const dir = path.join(project, '.planning', 'intel', 'classifications');
    const docs = [
      doc(path.join(project, 'specs/adr/1.md'), { dependsOn: ['specs/adr/2.md'] }),
      doc(path.join(project, 'specs/adr/2.md'), { dependsOn: ['/specs/adr/1.md'] }),
    ];
    docs.forEach((d, i) => fs.writeFileSync(path.join(dir, `c${i}.json`), JSON.stringify(d)));
    const expected = [[path.join(project, 'specs/adr/1.md').split(path.sep).join('/'), path.join(project, 'specs/adr/2.md').split(path.sep).join('/')]];
    return { project, dir, expected };
  }

  test('the real query matches project-root entries against absolute source paths, run from the project root', () => {
    const { project, dir, expected } = rootedProject();
    const result = cycleCheck(dir, { cwd: project });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('the real query reports the same cycle from a nested subdirectory of the project', () => {
    const { project, dir, expected } = rootedProject();
    const result = cycleCheck(dir, { cwd: path.join(project, 'sub', 'dir') });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('the real query reports the same cycle from an unrelated directory with --cwd <project root>', () => {
    const { project, dir, expected } = rootedProject();
    const elsewhere = fs.realpathSync(createTempDir('gsd-ingest-elsewhere-'));
    tmpDirs.push(elsewhere);
    const result = cycleCheck(dir, { cwd: elsewhere, extra: ['--cwd', project] });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('the root comes from the absolute --dir, so the cycle is reported from an unrelated directory with no --cwd', () => {
    const { dir, expected } = rootedProject();
    const elsewhere = fs.realpathSync(createTempDir('gsd-ingest-elsewhere-'));
    tmpDirs.push(elsewhere);
    const result = cycleCheck(dir, { cwd: elsewhere });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('the cycle is reported from the parent of the project with no --cwd', () => {
    const { project, dir, expected } = rootedProject();
    const result = cycleCheck(dir, { cwd: path.dirname(project) });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('the cycle is reported from the filesystem root with no --cwd', () => {
    const { dir, expected } = rootedProject();
    const result = cycleCheck(dir, { cwd: path.parse(dir).root });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('a classifications directory outside any project falls back to the dispatcher root (--cwd <project>)', () => {
    const { project, expected } = rootedProject();
    const outside = classificationsDir([
      doc(path.join(project, 'specs/adr/1.md'), { dependsOn: ['specs/adr/2.md'] }),
      doc(path.join(project, 'specs/adr/2.md'), { dependsOn: ['/specs/adr/1.md'] }),
    ]);
    const result = cycleCheck(outside, { cwd: outside, extra: ['--cwd', project] });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.json.cycles, expected);
  });

  test('no project root anywhere and an absolute source_path listing an entry that matches no classified document without the root is an error naming the missing root, not an empty cycle list', () => {
    const dir = classificationsDir([
      doc('/proj/specs/adr/1.md', { dependsOn: ['specs/adr/2.md'] }),
      doc('/proj/specs/adr/2.md', { dependsOn: ['/specs/adr/1.md'] }),
    ]);
    const result = cycleCheck(dir);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /cannot resolve the project root: no \.planning directory at or above /);
    assert.doesNotMatch(result.stderr, /\n\s+at /);
  });

  test('no project root and an absolute source_path whose only entry is dangling exits 1', () => {
    const dir = classificationsDir([doc('/proj/a.md', { dependsOn: ['missing.md'] })]);
    const result = cycleCheck(dir);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /cannot resolve the project root/);
  });

  test('the depends_on entries of every classification sharing a source_path are merged, in either file order, by the missing-root check and the cycle search alike', () => {
    for (const order of [[[], ['zzz.md']], [['zzz.md'], []]]) {
      const missingRoot = cycleCheck(classificationsDir(order.map((dependsOn) => doc('/proj/a.md', { dependsOn }))));
      assert.equal(missingRoot.exitCode, 1);
      assert.match(missingRoot.stderr, /cannot resolve the project root/);
    }
    for (const order of [[[], ['b.md']], [['b.md'], []]]) {
      const cyclic = cycleCheck(classificationsDir([
        ...order.map((dependsOn) => doc('/proj/a.md', { dependsOn })),
        doc('/proj/b.md', { dependsOn: ['a.md'] }),
      ]));
      assert.equal(cyclic.exitCode, 0);
      assert.deepEqual(cyclic.json.cycles, [['/proj/a.md', '/proj/b.md']]);
      assert.deepEqual(cyclic.json.cyclic, ['/proj/a.md', '/proj/b.md']);
    }
  });

  test('a case-only entry is matched the same way by the missing-root check and the cycle search: reported without a root on a case-folding filesystem, an error on a case-sensitive one', () => {
    const dir = classificationsDir([
      doc('/proj/notes/A.md', { dependsOn: ['b.md'] }),
      doc('/proj/notes/B.md', { dependsOn: ['a.md'] }),
    ]);
    const result = cycleCheck(dir);
    // Independent oracle: the case-swapped name of a classification file exists only on a case-folding filesystem.
    const folds = fs.existsSync(path.join(dir, 'C000.JSON'));
    assert.equal(isCaseInsensitiveDirectory(dir), folds);
    if (folds) {
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.json.cycles, [['/proj/notes/A.md', '/proj/notes/B.md']]);
    } else {
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout.trim(), '');
      assert.match(result.stderr, /cannot resolve the project root/);
    }
  });

  test('a relative --dir resolves against --cwd, not the process working directory', () => {
    const { project, expected } = rootedProject();
    const elsewhere = fs.realpathSync(createTempDir('gsd-ingest-elsewhere-'));
    tmpDirs.push(elsewhere);
    const result = runGsdToolsCaptured(
      ['query', 'ingest-docs.cycle-check', '--dir', '.planning/intel/classifications', '--cwd', project],
      elsewhere,
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout).cycles, expected);
  });

  test('a relative --dir resolves against the invoking directory when there is no --cwd', () => {
    const { project, expected } = rootedProject();
    const result = runGsdToolsCaptured(
      ['query', 'ingest-docs.cycle-check', '--dir', 'intel/classifications'],
      path.join(project, '.planning'),
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout).cycles, expected);
  });

  test('a relative --dir resolves against --project-dir when there is no --cwd, as the other relative-path flags do', () => {
    const { project, expected } = rootedProject();
    const elsewhere = fs.realpathSync(createTempDir('gsd-ingest-elsewhere-'));
    tmpDirs.push(elsewhere);
    const result = runGsdToolsCaptured(
      ['query', 'ingest-docs.cycle-check', '--dir', '.planning/intel/classifications', '--project-dir', project],
      elsewhere,
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout).cycles, expected);
  });

  test('a relative --dir resolves against --project-dir when --cwd is also given', () => {
    const { project, expected } = rootedProject();
    const decoy = fs.realpathSync(createTempDir('gsd-ingest-decoy-'));
    tmpDirs.push(decoy);
    const result = runGsdToolsCaptured(
      ['query', 'ingest-docs.cycle-check', '--dir', '.planning/intel/classifications', '--cwd', decoy, '--project-dir', project],
      decoy,
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout).cycles, expected);
  });

  test('a percent-encoded entry names the document with the decoded name', () => {
    const docs = [doc('d/my doc.md', { dependsOn: ['b.md'] }), doc('d/b.md', { dependsOn: ['my%20doc.md#s'] })];
    assert.deepEqual(findDependencyCycles(docs).cycles, [['d/b.md', 'd/my doc.md']]);
  });

  test('a malformed percent escape keeps the raw text and does not throw', () => {
    const docs = [doc('d/100%.md', { dependsOn: ['b.md'] }), doc('d/b.md', { dependsOn: ['100%.md', '%E0%A4%A.md'] })];
    assert.deepEqual(findDependencyCycles(docs).cycles, [['d/100%.md', 'd/b.md']]);
  });

  test('a path differing only in case matches when no exact match exists and caseInsensitive is set', () => {
    const docs = [doc('d/A.md', { dependsOn: ['b.md'] }), doc('d/b.md', { dependsOn: ['a.md'] })];
    assert.deepEqual(findDependencyCycles(docs, { caseInsensitive: true }).cycles, [['d/A.md', 'd/b.md']]);
  });

  test('a path differing only in case is a distinct document by default (case-sensitive filesystem)', () => {
    const docs = [doc('/p/d/a.md', { dependsOn: ['B.md'] }), doc('/p/d/b.md', { dependsOn: ['a.md'] })];
    assert.deepEqual(findDependencyCycles(docs).cycles, []);
    assert.deepEqual(findDependencyCycles(docs, { caseInsensitive: false }).cycles, []);
    assert.deepEqual(findDependencyCycles(docs, { caseInsensitive: true }).cycles, [['/p/d/a.md', '/p/d/b.md']]);
  });

  test('an exact match wins over a case-only match', () => {
    const docs = [doc('d/a.md', { dependsOn: ['b.md'] }), doc('d/b.md', { dependsOn: [] }), doc('d/B.md', { dependsOn: ['a.md'] })];
    assert.deepEqual(findDependencyCycles(docs, { caseInsensitive: true }).cycles, []);
  });

  describe('the case-folding probe', () => {
    const names = () => ['c000.json', 'notes.txt'];

    const regular = (ino) => ({ dev: 1n, ino, isSymbolicLink: () => false });

    test('a swapped-case name that is the same file (same dev and ino) means a case-insensitive filesystem', () => {
      const lstatSync = () => regular(7n);
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: names, lstatSync }), true);
    });

    test('a swapped-case name that is another file, or missing, means a case-sensitive filesystem', () => {
      const other = (file) => regular(file.endsWith('c000.json') ? 7n : 8n);
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: names, lstatSync: other }), false);
      const missing = (file) => {
        if (file.endsWith('c000.json')) return regular(7n);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: names, lstatSync: missing }), false);
    });

    test('a planted hardlink to the same file under the swapped-case name is its own entry: case-sensitive, no false cycle', () => {
      const planted = () => ['c000.json', 'C000.JSON'];
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: planted, lstatSync: () => regular(7n) }), false);
    });

    test('a planted symlink under the swapped-case name is case-sensitive, whether or not it is listed', () => {
      const planted = () => ['c000.json', 'C000.JSON'];
      const link = (file) => ({ dev: 1n, ino: 7n, isSymbolicLink: () => file.endsWith('C000.JSON') });
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: planted, lstatSync: link }), false);
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: names, lstatSync: link }), false);
      const originalLink = (file) => ({ dev: 1n, ino: 7n, isSymbolicLink: () => file.endsWith('c000.json') });
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: names, lstatSync: originalLink }), false);
    });

    test('a hardlink planted beside a real file does not make a case-sensitive directory case-insensitive (real directory)', (t) => {
      const dir = classificationsDir([doc('a.md')]);
      try {
        fs.linkSync(path.join(dir, 'c000.json'), path.join(dir, 'C000.JSON'));
      } catch (e) {
        // A case-folding filesystem cannot hold both names: the planted link does not exist there.
        if (e.code === 'EEXIST') {
          t.skip('case-folding filesystem: the swapped-case hardlink cannot exist');
          return;
        }
        throw e;
      }
      assert.equal(isCaseInsensitiveDirectory(dir), false);
    });

    test('a directory with no classification file, or one that cannot be read, is not case-insensitive', () => {
      assert.equal(isCaseInsensitiveDirectory('/x', { readdirSync: () => ['notes.txt'], lstatSync: () => regular(7n) }), false);
      assert.equal(isCaseInsensitiveDirectory('/nonexistent-gsd-6693'), false);
    });

    test('the probe only reads: the real directory is unchanged', () => {
      const dir = classificationsDir([doc('a.md')]);
      const before = fs.readdirSync(dir);
      isCaseInsensitiveDirectory(dir);
      assert.deepEqual(fs.readdirSync(dir), before);
    });
  });
});

describe('ingest-docs.cycle-check: file-count cap and descriptor reads (#6693)', () => {
  const { MAX_CLASSIFICATION_FILES, readClassifications } = require('../gsd-core/bin/lib/ingest-docs.cjs');

  for (const [label, extra, refused] of [['limit-1', -1, false], ['limit', 0, false], ['limit+1', 1, true]]) {
    test(`${label} classification files (MAX_CLASSIFICATION_FILES ${label}) are ${refused ? 'refused' : 'read'}`, () => {
      const dir = createTempDir('gsd-ingest-cap-');
      tmpDirs.push(dir);
      const count = MAX_CLASSIFICATION_FILES + extra;
      for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dir, `c${i}.json`), '{}');
      const result = readClassifications(dir);
      if (refused) {
        assert.equal(result.ok, false);
        assert.match(result.error, /exceeds the \d+-file limit/);
      } else {
        assert.equal(result.ok, true);
        assert.equal(result.classifications.length, count);
      }
    });
  }

  // Aggregate cap: four 10-byte files are 40 bytes; the seam lowers the cap so the boundary needs no large fixture.
  for (const [label, cap, refused] of [['limit-1', 41, false], ['limit', 40, false], ['limit+1', 39, true]]) {
    test(`${label}: 40 bytes of classifications under a ${cap}-byte total cap are ${refused ? 'refused' : 'read'}`, () => {
      const dir = createTempDir('gsd-ingest-total-');
      tmpDirs.push(dir);
      for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(dir, `c${i}.json`), '{"k":"vv"}'.padEnd(10, ' '));
      const result = readClassifications(dir, { maxTotalBytes: cap });
      if (refused) {
        assert.equal(result.ok, false);
        assert.match(result.error, new RegExp(`exceeds the ${cap}-byte total limit`));
      } else {
        assert.equal(result.ok, true);
        assert.equal(result.classifications.length, 4);
      }
    });
  }

  // Aggregate cap counts the bytes read, not the decoded text: 0xFF 0xFE decode to two 3-byte replacement characters.
  for (const [label, cap, refused] of [['limit-1', 41, false], ['limit', 40, false], ['limit+1', 39, true]]) {
    test(`${label}: 40 bytes of invalid UTF-8 classifications under a ${cap}-byte total cap are ${refused ? 'refused' : 'read'}`, () => {
      const dir = createTempDir('gsd-ingest-utf8-');
      tmpDirs.push(dir);
      for (let i = 0; i < 4; i++) {
        fs.writeFileSync(path.join(dir, `c${i}.json`), Buffer.concat([Buffer.from('{"k":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]));
      }
      const result = readClassifications(dir, { maxTotalBytes: cap });
      if (refused) {
        assert.equal(result.ok, false);
        assert.match(result.error, new RegExp(`40 bytes of classifications exceeds the ${cap}-byte total limit`));
      } else {
        assert.equal(result.ok, true);
        assert.equal(result.classifications.length, 4);
      }
    });
  }

  test('a FIFO named *.json is refused as not a regular file and the command returns', { skip: process.platform === 'win32' ? 'mkfifo is unavailable on Windows' : false }, () => {
    const dir = createTempDir('gsd-ingest-fifo-');
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, 'c0.json'), '{}');
    throwIfFailed(runHook(path.join(dir, 'c1.json'), [], { interpreter: 'mkfifo' }), 'mkfifo');
    const result = readClassifications(dir);
    assert.equal(result.ok, false);
    assert.match(result.error, /c1\.json: it is not a regular file/);
  });

  /** A directory of 1 MiB files totalling MAX_CLASSIFICATION_TOTAL_BYTES + extraBytes; returns the file count. */
  function totalFixture(dir, extraBytes) {
    const { MAX_CLASSIFICATION_BYTES, MAX_CLASSIFICATION_TOTAL_BYTES } = require('../gsd-core/bin/lib/ingest-docs.cjs');
    const head = '{"p":"';
    const tail = '"}';
    // A one-byte remainder is whitespace: the total cap is checked before the parse.
    const fileOf = (size) => (size < head.length + tail.length ? ' '.repeat(size) : head + 'x'.repeat(size - head.length - tail.length) + tail);
    let remaining = MAX_CLASSIFICATION_TOTAL_BYTES + extraBytes;
    let count = 0;
    while (remaining > 0) {
      const size = Math.min(MAX_CLASSIFICATION_BYTES, remaining);
      fs.writeFileSync(path.join(dir, `c${String(count++).padStart(3, '0')}.json`), fileOf(size));
      remaining -= size;
    }
    return count;
  }

  test('the query refuses a directory one byte over the total cap through error() alone, naming the cap', () => {
    const dir = createTempDir('gsd-ingest-total-');
    tmpDirs.push(dir);
    totalFixture(dir, 1);
    const result = cycleCheck(dir);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /16777216/);
  });

  for (const [label, extraBytes, refused] of [['limit-1', -1, false], ['limit', 0, false], ['limit+1', 1, true]]) {
    test(`MAX_CLASSIFICATION_TOTAL_BYTES ${label}: files totalling the real cap${refused ? ' plus one byte' : ''} are ${refused ? 'refused' : 'read'}`, () => {
      const dir = createTempDir('gsd-ingest-total-');
      tmpDirs.push(dir);
      const count = totalFixture(dir, extraBytes);
      const result = readClassifications(dir);
      if (refused) {
        assert.equal(result.ok, false);
        assert.match(result.error, /byte total limit/);
      } else {
        assert.equal(result.ok, true);
        assert.equal(result.classifications.length, count);
      }
    });
  }

  test('the query refuses a directory over the file cap through error() alone', () => {
    const dir = createTempDir('gsd-ingest-cap-');
    tmpDirs.push(dir);
    for (let i = 0; i <= MAX_CLASSIFICATION_FILES; i++) fs.writeFileSync(path.join(dir, `c${i}.json`), '{}');
    const result = cycleCheck(dir);
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, /file limit/);
  });

  test('a regular file swapped for a symlink after the directory listing is refused, not followed', { skip: fs.constants.O_NOFOLLOW === undefined }, () => {
    const dir = classificationsDir([doc('benign.md')]);
    const outside = classificationsDir([doc('OUTSIDE.md')]);
    const victim = path.join(dir, 'c000.json');
    const realReaddir = fs.readdirSync;
    fs.readdirSync = (...args) => {
      const names = realReaddir.apply(fs, args);
      fs.unlinkSync(victim);
      fs.symlinkSync(path.join(outside, 'c000.json'), victim);
      return names;
    };
    let result;
    try {
      result = readClassifications(dir);
    } finally {
      fs.readdirSync = realReaddir;
    }
    assert.equal(result.ok, false);
    assert.match(result.error, /c000\.json: it is a symbolic link/);
  });

  describe('where O_NOFOLLOW is undefined (Windows) the lstat and dev/ino identity stand in for it', () => {
    test('a regular file whose inode differs between the lstat and the open descriptor is refused', () => {
      const dir = classificationsDir([doc('benign.md')]);
      const real = fs.lstatSync;
      const swapped = (file) => {
        const stat = real(file, { bigint: true });
        return { dev: stat.dev, ino: stat.ino + 1n, isSymbolicLink: () => false, isFile: () => true };
      };
      const result = readClassifications(dir, { noFollow: undefined, lstatSync: swapped });
      assert.equal(result.ok, false);
      assert.match(result.error, /c000\.json: it changed while being opened/);
    });

    // A Windows file id can exceed 2^53: as a number, 2^53 and 2^53 + 1 are the same value. Both stats are
    // stubbed, and each answers in the form it is asked for, so number-based stats fail this row on every OS.
    test('inodes above 2^53 that differ by 1 are refused', (t) => {
      const dir = classificationsDir([doc('benign.md')]);
      const big = 2n ** 53n;
      const idAs = (ino, options) => (options?.bigint ? ino : Number(ino));
      const realLstat = fs.lstatSync;
      const realFstat = fs.fstatSync;
      t.mock.method(fs, 'fstatSync', (fd, options) => {
        const stat = realFstat(fd, options);
        return { dev: stat.dev, ino: idAs(big, options), size: stat.size, isFile: () => true };
      });
      const lstatSync = (file, options) => {
        const stat = realLstat(file, options);
        return { dev: stat.dev, ino: idAs(big + 1n, options), isSymbolicLink: () => false, isFile: () => true };
      };
      const result = readClassifications(dir, { noFollow: undefined, lstatSync });
      assert.equal(result.ok, false);
      assert.match(result.error, /c000\.json: it changed while being opened/);
    });

    test('a different device with the same inode is refused too', () => {
      const dir = classificationsDir([doc('benign.md')]);
      const real = fs.lstatSync;
      const otherDevice = (file) => {
        const stat = real(file, { bigint: true });
        return { dev: stat.dev + 1n, ino: stat.ino, isSymbolicLink: () => false, isFile: () => true };
      };
      const result = readClassifications(dir, { noFollow: undefined, lstatSync: otherDevice });
      assert.equal(result.ok, false);
      assert.match(result.error, /it changed while being opened/);
    });

    test('a symbolic link seen by the lstat is refused before the open', () => {
      const dir = classificationsDir([doc('benign.md')]);
      const link = () => ({ dev: 0n, ino: 0n, isSymbolicLink: () => true });
      const result = readClassifications(dir, { noFollow: undefined, lstatSync: link });
      assert.equal(result.ok, false);
      assert.match(result.error, /c000\.json: it is a symbolic link/);
    });

    test('a non-regular file seen by the lstat is refused before the open', () => {
      const dir = classificationsDir([doc('benign.md')]);
      const pipe = () => ({ dev: 0n, ino: 0n, isSymbolicLink: () => false, isFile: () => false });
      const result = readClassifications(dir, { noFollow: undefined, lstatSync: pipe });
      assert.equal(result.ok, false);
      assert.match(result.error, /c000\.json: it is not a regular file/);
    });

    test('an unchanged identity reads the file', () => {
      const dir = classificationsDir([doc('benign.md')]);
      const result = readClassifications(dir, { noFollow: undefined });
      assert.equal(result.ok, true);
      assert.equal(result.classifications.length, 1);
    });
  });
});

// ─── Contract: the agent text the runtime loads ─────────────────────────────

function readAgent(name) {
  return fs.readFileSync(path.join(AGENTS, name), 'utf-8');
}

function section(content, open, close) {
  const start = content.indexOf(open);
  assert.notEqual(start, -1, `${open} must be present`);
  const end = content.indexOf(close, start + open.length);
  assert.notEqual(end, -1, `${close} must follow ${open}`);
  return content.slice(start + open.length, end);
}

/** Field names of the one-line schema restatement, in order. */
function restatedFields(classifier) {
  const body = section(classifier, '<terminal_output_schema_restatement>', '</terminal_output_schema_restatement>');
  const objectText = /`\{([^`]*)\}`/.exec(body.replace(/\s+/g, ' '));
  assert.ok(objectText, 'the restatement carries the schema object');
  const fields = [];
  let depth = 0;
  let current = '';
  for (const ch of objectText[1]) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields.map((f) => f.trim().split(/[\s(]/)[0]);
}

/** Keys of the JSON schema block under the write_output step. */
function schemaBlockKeys(classifier) {
  const lines = splitLines(section(classifier, '<step name="write_output">', '</step>'));
  const block = scanFencedBlocks(lines).find((b) => b.closeLineIdx !== -1 && (b.infoString || '').trim() === 'json');
  assert.ok(block, 'write_output carries the JSON schema block');
  return lines
    .slice(block.openLineIdx + 1, block.closeLineIdx)
    .map((line) => /^ {2}"([a-z_]+)":/.exec(line))
    .filter(Boolean)
    .map((m) => m[1]);
}

describe('ingest-docs agents carry the depends_on contract (#6693)', () => {
  for (const file of ['gsd-doc-classifier.md', 'gsd-doc-classifier.compact.md']) {
    test(`${file} lists depends_on in the schema restatement and the JSON schema block`, () => {
      const classifier = readAgent(file);
      assert.ok(restatedFields(classifier).includes('depends_on'));
      assert.ok(schemaBlockKeys(classifier).includes('depends_on'));
    });

    test(`${file} says navigation links are not dependencies`, () => {
      const classifier = readAgent(file);
      assert.match(classifier, /Navigation links are not dependencies/);
      assert.match(classifier, /subset of `cross_refs`/);
    });
  }

  for (const file of ['gsd-doc-synthesizer.md', 'gsd-doc-synthesizer.compact.md']) {
    test(`${file} cycle_detection runs the query and says navigation-only cycles are not blockers`, () => {
      const step = section(readAgent(file), '<step name="cycle_detection">', '</step>');
      assert.match(step, /ingest-docs\.cycle-check/);
      assert.match(step, /--dir/);
      assert.match(step, /`depends_on`/);
      assert.match(step, /[Nn]avigation-only cycles/);
      assert.match(step, /not blockers/);
      assert.match(step, /depth_exceeded/);
      // The depth-cap abort names the --manifest blocker (the acceptance criterion), in the same sentence.
      assert.match(step, /`?depth_exceeded`? (?:is )?true[^.]*(?:abort|BLOCKER)[^.]*`--manifest`/);
      assert.doesNotMatch(step, /three-color/);
    });
  }

  test('the classifier schema field list is the same in the full and compact variants', () => {
    const full = readAgent('gsd-doc-classifier.md');
    const compact = readAgent('gsd-doc-classifier.compact.md');
    assert.deepEqual(restatedFields(full), restatedFields(compact));
    assert.deepEqual(schemaBlockKeys(full), schemaBlockKeys(compact));
    assert.deepEqual(restatedFields(full).filter((f) => f !== 'notes'), schemaBlockKeys(full).filter((f) => f !== 'notes'));
  });
});

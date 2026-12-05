// The pattern measure on the previews (patternDimAxes): whichever X / Y
// menu is picked (Spacing, Extent, Overall, Gap) is drawn from where it
// starts to where it stops, and that length is the number typed.
// patternDimAxes lives only in config.html, so it's taken from there; the
// copies' places come from the generator.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
function source(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) break;
  }
  return html.slice(start, i + 1);
}
const patternDimAxes = new Function('return ' + source('patternDimAxes'))();
const gen = makeQuickCutGenerator(false);
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);

// A w x h rectangle's edge about its center, as points.
function box(w, h) {
  const pts = [];
  for (let k = 0; k <= 20; k++) {
    const t = k / 20;
    pts.push({ u: -w / 2 + t * w, v: -h / 2 }, { u: -w / 2 + t * w, v: h / 2 }, { u: -w / 2, v: -h / 2 + t * h }, { u: w / 2, v: -h / 2 + t * h });
  }
  return pts;
}
// The measure's length along its axis (a Gap: across the gap), and the
// axis it was drawn for.
function length(d) {
  if (d.gap) return Math.hypot(d.gap.b.u - d.gap.a.u, d.gap.b.v - d.gap.a.v);
  return d.axis === 'x' ? d.ends[1].u - d.ends[0].u : d.ends[1].v - d.ends[0].v;
}
const pattern = (o) => ({ enabled: true, style: 'linear', xCount: 3, yCount: 4, xDist: 30, yDist: 20, angle: 0, ...o });
function measure(pat, modes, local = box(10, 6), g = 0, far = false, first = { x: 5, y: -7 }) {
  return patternDimAxes(pat, modes, gen.computePatternPositions(pat), first, local, g, far);
}

test('Spacing: between two neighbouring copies\' centers', () => {
  for (const far of [false, true]) {
    const dm = measure(pattern(), { x: 'spacing', y: 'spacing' }, box(10, 6), 0, far);
    const [x, y] = dm.axes;
    near(length(x), 30, 'x'); near(length(y), 20, 'y');
    assert.equal(x.value, 30); assert.equal(y.value, 20);
    assert.ok(x.centers && y.centers);
  }
});

test('Extent: first copy\'s center to the last\'s, the number typed', () => {
  // Extent: xDist / yDist are the first-to-last distances.
  const dm = measure(pattern({ xExtent: true, yExtent: true, xDist: 90, yDist: 75 }), { x: 'extent', y: 'extent' });
  const [x, y] = dm.axes;
  near(length(x), 90, 'x'); near(length(y), 75, 'y');
  assert.equal(x.value, 90); assert.equal(y.value, 75);
});

test('Overall: outer edge of the first copy to the outer edge of the last', () => {
  // 3 copies 10 wide 30 apart: 70 overall; 4 rows 6 tall 20 apart: 66.
  for (const g of [0, 1.5]) {
    const dm = measure(pattern({ xOverall: 70 + 2 * g, yOverall: 66 + 2 * g }), { x: 'overall', y: 'overall' }, box(10, 6), g);
    const [x, y] = dm.axes;
    near(length(x), 70 + 2 * g, 'x, grow ' + g); near(length(y), 66 + 2 * g, 'y, grow ' + g);
    assert.equal(x.value, 70 + 2 * g);
    assert.ok(!x.centers);
  }
});

test('Gap: across the gap between two neighbours\' edges', () => {
  for (const far of [false, true]) {
    for (const g of [0, 1]) {
      const dm = measure(pattern({ xGap: 20 - 2 * g, yGap: 14 - 2 * g }), { x: 'gap', y: 'gap' }, box(10, 6), g, far);
      const [x, y] = dm.axes;
      near(length(x), 20 - 2 * g, 'x'); near(length(y), 14 - 2 * g, 'y');
      assert.equal(x.value, 20 - 2 * g);
      // Across X runs along u, across Y along v.
      near(x.gap.a.v, x.gap.b.v, 'x level'); near(y.gap.a.u, y.gap.b.u, 'y plumb');
    }
  }
});

test('Mixed modes, and the copies run the other way', () => {
  const dm = measure(pattern({ xDist: -30, yExtent: true, yDist: -60 }), { x: 'spacing', y: 'extent' });
  const [x, y] = dm.axes;
  near(Math.abs(length(x)), 30, 'x'); near(Math.abs(length(y)), 60, 'y');
});

test('Turned rows: measured along the rows and across them', () => {
  const pat = pattern({ angle: 30, rotateShapes: true, xExtent: true, xDist: 60, yOverall: 66 });
  const dm = measure(pat, { x: 'extent', y: 'overall' });
  near(dm.ca, Math.cos(Math.PI / 6), 'cos'); near(dm.sa, Math.sin(Math.PI / 6), 'sin');
  near(length(dm.axes[0]), 60, 'x'); near(length(dm.axes[1]), 66, 'y');
  // The ends are the copies' centers in the rows' frame.
  const pos = gen.computePatternPositions(pat), first = { x: 5, y: -7 };
  const U = (p) => (first.x + p.x - pos[0].x) * dm.ca + (first.y + p.y - pos[0].y) * dm.sa;
  const us = pos.map(U);
  near(dm.axes[0].ends[0].u, Math.min(...us), 'from the first column'); near(dm.axes[0].ends[1].u, Math.max(...us), 'to the last');
});

test('Honeycomb: row to row, and the gap to the next row', () => {
  const dm = measure(pattern({ style: 'honeycomb', yGap: 9 }), { x: 'spacing', y: 'gap' }, box(10, 6));
  near(length(dm.axes[0]), 30, 'x');
  // Shifted rows: the nearest copy of the next row is 15 across, 20 up,
  // so the corners come closest: 5 across, 14 up.
  near(length(dm.axes[1]), Math.hypot(5, 14), 'y gap');
});

test('Big views (far): taken on the copies nearest the measure', () => {
  const dm = measure(pattern({ xExtent: true, xDist: 60, yExtent: true, yDist: 60 }), { x: 'extent', y: 'extent' }, box(10, 6), 0, true);
  const [x, y] = dm.axes;
  // X above the copies: its ends on the back row; Y to the right: on the right column.
  near(x.ends[0].v, -7 + 60, 'x on the back row'); near(x.ends[1].v, -7 + 60, 'x on the back row');
  near(y.ends[0].u, 5 + 60, 'y on the right column'); near(y.ends[1].u, 5 + 60, 'y on the right column');
  const sp = measure(pattern(), { x: 'spacing', y: 'spacing' }, box(10, 6), 0, true);
  near(sp.axes[0].ends[0].v, -7 + 60, 'spacing: x on the back row'); near(sp.axes[1].ends[0].u, 5 + 60, 'spacing: y on the right column');
  const below = measure(pattern({ xExtent: true, xDist: 60, yExtent: true, yDist: 60 }), { x: 'extent', y: 'extent' });
  near(below.axes[0].ends[0].v, -7, 'small preview: x on the front row');
  near(below.axes[1].ends[0].u, 5, 'small preview: y on the left column');
});

test('Grid (Slot): line to line, or the first line to the last', () => {
  const pat = pattern({ style: 'grid', xCount: 4, yCount: 3, xDist: 25, yDist: 40 });
  const pos = gen.computePatternPositions(pat);
  const sp = patternDimAxes(pat, { x: 'spacing', y: 'spacing' }, pos, { x: 0, y: 0 }, null, 2, true);
  near(length(sp.axes[0]), 25, 'x spacing'); near(length(sp.axes[1]), 40, 'y spacing');
  // The first line (a row) is at the middle of its span: the columns start 37.5 left of it.
  near(sp.axes[0].ends[0].u, -37.5, 'first column');
  const ex = patternDimAxes(pattern({ style: 'grid', xCount: 4, yCount: 3, xDist: 75, yDist: 80, xExtent: true, yExtent: true }),
                            { x: 'extent', y: 'extent' }, pos, { x: 0, y: 0 }, null, 2, true);
  near(length(ex.axes[0]), 75, 'width'); near(length(ex.axes[1]), 80, 'height');
  near(ex.box.u1 - ex.box.u0, 75 + 4, 'box grown by the line\'s half width');
});

test('Nothing to measure: one copy, a circle pattern, pattern off', () => {
  assert.equal(measure(pattern({ xCount: 1, yCount: 1 }), { x: 'spacing', y: 'spacing' }), null);
  assert.equal(measure({ enabled: true, style: 'circular', count: 6, radius: 40, startAngle: 0, totalAngle: 360 }, { x: 'spacing', y: 'spacing' }), null);
  assert.equal(patternDimAxes({ enabled: false }, {}, [{ x: 0, y: 0 }], { x: 0, y: 0 }, box(1, 1), 0), null);
  // Copies stacked (X spacing 0): no X measure of 0 to a copy above.
  const stacked = measure(pattern({ xDist: 0 }), { x: 'spacing', y: 'spacing' });
  assert.deepEqual(stacked.axes.map(a => a.axis), ['y']);
  // One row: only X is measured.
  const one = measure(pattern({ yCount: 1 }), { x: 'spacing', y: 'spacing' });
  assert.deepEqual(one.axes.map(a => a.axis), ['x']);
});

test('The copies each measure is taken from (outlined on the view)', () => {
  const pat = pattern();
  const pos = gen.computePatternPositions(pat);
  const idx = (u, v) => pos.findIndex(p => Math.abs(p.x - pos[0].x - u) < 1e-9 && Math.abs(p.y - pos[0].y - v) < 1e-9);
  // Spacing and Gap: the measured copy and its neighbour (big views: back row, right column).
  for (const m of ['spacing', 'gap']) {
    const dm = measure(pattern(m === 'gap' ? { xGap: 20, yGap: 14 } : {}), { x: m, y: m }, box(10, 6), 0, true);
    assert.deepEqual(dm.axes[0].copies, [idx(0, 60), idx(30, 60)], m + ' x');
    assert.deepEqual(dm.axes[1].copies, [idx(60, 0), idx(60, 20)], m + ' y');
  }
  // Extent and Overall: the outermost copies.
  const ex = measure(pattern({ xExtent: true, xDist: 60, yExtent: true, yDist: 60 }), { x: 'extent', y: 'extent' }, box(10, 6), 0, true);
  assert.deepEqual([...ex.axes[0].copies].sort(), [idx(0, 60), idx(60, 60)].sort(), 'extent x');
  const ov = measure(pattern({ xOverall: 70, yOverall: 66 }), { x: 'overall', y: 'overall' }, box(10, 6), 0, true);
  const us = ov.axes[0].copies.map(i => pos[i].x - pos[0].x).sort((a, b) => a - b);
  assert.deepEqual(us, [0, 60], 'overall x: leftmost and rightmost columns');
});

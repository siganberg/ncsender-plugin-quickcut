// Concentric Copies: copies of a shape stepping inside or outside it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const gen = makeQuickCutGenerator(false);
const common = {
  origin: 'center', bitDiameter: 3, depth: 2, depthOfCut: 1,
  feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 0, mistM7: false, floodM8: false
};
const concentric = (o) => ({ enabled: true, copies: 3, direction: 'inside', stepMode: 'distance', step: 25, spacing: 'offset', shiftX: 0, shiftY: 0, turn: 0, ...o });
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`);
const plan = (p, shape) => gen.concentricPlan(p, shape, gen.concentricFits(shape));

test('circle: inside copies 25 apart, smallest first, the shape last', () => {
  const p = { ...common, diameter: 200, cutType: 'inner', concentric: concentric() };
  const list = plan(p, 'circle').list;
  assert.deepEqual(list.map(e => e.params.diameter), [50, 100, 150, 200]);
  assert.deepEqual(list.map(e => e.k), [3, 2, 1, 0]);
  const g = gen.generateCircleProgram(p);
  // Each one starts at its rightmost point less the bit's radius.
  const starts = g.split('\n').filter(l => /^G0 X\S+ Y0\.000$/.test(l)).map(l => parseFloat(l.slice(4)));
  assert.deepEqual(starts, [23.5, 48.5, 73.5, 98.5]);
  assert.match(g, /\(Concentric copies: 3 inside, 25mm apart, offset\)/);
  assert.deepEqual(g.match(/^\((Concentric copy \d|The shape): cut \d of 4\)$/gm), ['(Concentric copy 3: cut 1 of 4)', '(Concentric copy 2: cut 2 of 4)', '(Concentric copy 1: cut 3 of 4)', '(The shape: cut 4 of 4)']);
});

test('outside copies cut outward, the shape first', () => {
  const list = plan({ ...common, diameter: 20, cutType: 'outer', concentric: concentric({ direction: 'outside', step: 5 }) }, 'circle').list;
  assert.deepEqual(list.map(e => e.params.diameter), [20, 30, 40, 50]);
});

test('copies too small for the bit are left out and the header says so', () => {
  const p = { ...common, diameter: 60, cutType: 'inner', concentric: concentric({ step: 20 }) };
  const pl = plan(p, 'circle');
  assert.deepEqual(pl.list.map(e => e.params.diameter), [20, 60]);
  assert.equal(pl.skipped, 2);
  assert.match(gen.generateCircleProgram(p), /\(Concentric copies: 1 inside, 20mm apart, offset\)\n\(Concentric copies too small, left out: 2\)/);
});

test('rectangle offset: sides move, corners round outward and stay sharp inward', () => {
  const out = plan({ ...common, width: 50, height: 30, cornerRadius: 0, cutType: 'outer', concentric: concentric({ direction: 'outside', step: 5, copies: 2 }) }, 'rectangle').list;
  assert.deepEqual(out.map(e => [e.params.width, e.params.height, e.params.cornerRadius]), [[50, 30, 0], [60, 40, 5], [70, 50, 10]]);
  const ins = plan({ ...common, width: 50, height: 30, cornerRadius: 4, cutType: 'inner', concentric: concentric({ step: 5, copies: 2 }) }, 'rectangle').list;
  assert.deepEqual(ins.map(e => [e.params.width, e.params.height, e.params.cornerRadius]), [[30, 10, 0], [40, 20, 0], [50, 30, 4]]);
});

test('rectangle scale: the same shape, its longer half side the step less', () => {
  const list = plan({ ...common, width: 100, height: 50, cornerRadius: 10, cutType: 'outer', concentric: concentric({ step: 10, copies: 1, spacing: 'scale' }) }, 'rectangle').list;
  const e = list[0].params;
  near(e.width, 80, 'width'); near(e.height, 40, 'height'); near(e.cornerRadius, 8, 'corner');
});

test('ratio: each copy a share of the last, inside or outside', () => {
  const ins = plan({ ...common, diameter: 80, cutType: 'outer', concentric: concentric({ stepMode: 'ratio', step: 50, copies: 2 }) }, 'circle').list;
  assert.deepEqual(ins.map(e => e.params.diameter), [20, 40, 80]);
  const outs = plan({ ...common, diameter: 80, cutType: 'outer', concentric: concentric({ stepMode: 'ratio', step: 50, copies: 2, direction: 'outside' }) }, 'circle').list;
  assert.deepEqual(outs.map(e => e.params.diameter), [80, 160, 320]);
});

test('polygon offset moves its flats and rounds its corners', () => {
  const n = 6, R = 20, d = 4;
  const list = plan({ ...common, sides: n, radius: R, diameter: 2 * R, cornerRadius: 0, cutType: 'outer', concentric: concentric({ direction: 'outside', step: d, copies: 1 }) }, 'polygon').list;
  const e = list[1].params;
  near(e.radius * Math.cos(Math.PI / n), R * Math.cos(Math.PI / n) + d, 'apothem');
  near(e.cornerRadius, d, 'corner radius');
  assert.match(gen.generatePolygonProgram({ ...common, sides: n, radius: R, diameter: 2 * R, cutType: 'outer', concentric: concentric({ direction: 'outside', step: d, copies: 1 }) }), /\(Concentric copy 1: cut 2 of 2\)/);
});

test('star offset keeps its shape: every edge moves the step', () => {
  const p = { ...common, kind: 'star', sides: 5, diameter: 100, innerDiameter: 38.2, cutType: 'outer', concentric: concentric({ step: 5, copies: 1 }) };
  const e = plan(p, 'star').list[0].params;
  near(e.innerDiameter / e.diameter, 38.2 / 100, 'ratio kept');
  // The edge lines' distance from the center drops by 5.
  const h = (q) => { const v = gen.starVertices(q), a = v[0], b = v[1]; return Math.abs(a.x * b.y - a.y * b.x) / Math.hypot(b.x - a.x, b.y - a.y); };
  near(h(p) - h(e), 5, 'edge distance');
  assert.match(gen.generatePolygonProgram(p), /\(Concentric copy 1: cut 1 of 2\)/);
});

test('shift and turn grow with each copy', () => {
  const list = plan({ ...common, width: 60, height: 60, cutType: 'outer', concentric: concentric({ step: 5, copies: 2, shiftX: 2, shiftY: -1, turn: 15 }) }, 'rectangle').list;
  assert.deepEqual(list.map(e => [e.k, e.dx, e.dy, e.turn]), [[2, 4, -2, 30], [1, 2, -1, 15], [0, 0, 0, 0]]);
});

test('off, or no copies: the program is the shape alone', () => {
  const base = { ...common, diameter: 50, cutType: 'inner' };
  assert.equal(gen.generateCircleProgram({ ...base, concentric: concentric({ enabled: false }) }), gen.generateCircleProgram(base));
  assert.equal(gen.generateCircleProgram({ ...base, concentric: concentric({ copies: 0 }) }), gen.generateCircleProgram(base));
});

test('the origin is a corner of the shape and its concentric together', () => {
  // A 100 x 50 part from its front-left corner with 3 outside concentric copies 10
  // apart: nothing goes past X0 Y0 but the bit's radius.
  const xs = [], ys = [];
  gen.generateRectangleProgram({ ...common, width: 100, height: 50, cutType: 'outer', origin: 'front-left',
    concentric: concentric({ direction: 'outside', step: 10 }) }).split('\n').forEach(l => {
    const x = /X(-?[\d.]+)/.exec(l), y = /Y(-?[\d.]+)/.exec(l);
    if (/^G[0-3] /.test(l) && x) xs.push(+x[1]);
    if (/^G[0-3] /.test(l) && y) ys.push(+y[1]);
  });
  near(Math.min(...xs), -1.5, 'min X');
  near(Math.min(...ys), -1.5, 'min Y');
  near(Math.max(...xs), 160 + 1.5, 'max X');
});

const slotP = (o) => ({ ...common, slotType: 'straight', width: 20, length: 100, angleDeg: 0, cutType: 'inner', ...o });
const arcP = (o) => slotP({ slotType: 'arc', arcMode: 'radius', radius: 60, startAngleDeg: 0, sweepDeg: 90, ...o });

test('straight slot: offset keeps the centre line, width and length move together', () => {
  const list = plan(slotP({ concentric: concentric({ step: 4, copies: 2 }) }), 'slot').list;
  assert.deepEqual(list.map(e => [e.params.width, e.params.length]), [[4, 84], [12, 92], [20, 100]]);
  const out = plan(slotP({ cutType: 'outer', concentric: concentric({ direction: 'outside', step: 10 }) }), 'slot').list;
  assert.deepEqual(out.map(e => e.params.width), [20, 40, 60, 80]);
  const g = gen.generateSlotProgram(slotP({ concentric: concentric({ step: 4, copies: 2 }) }));
  assert.match(g, /\(Concentric copies: 2 inside, 4mm apart, offset\)/);
  assert.deepEqual(g.match(/^\((Concentric copy \d|The shape): cut \d of 3\)$/gm), ['(Concentric copy 2: cut 1 of 3)', '(Concentric copy 1: cut 2 of 3)', '(The shape: cut 3 of 3)']);
});

test('slot copies too narrow for the bit are left out', () => {
  const pl = plan(slotP({ concentric: concentric({ step: 2, copies: 5 }) }), 'slot');
  // Widths 16, 12, 8 and 4 (still wider than the 3 mm bit); 0 is no slot.
  assert.deepEqual(pl.list.map(e => e.params.width), [4, 8, 12, 16, 20]);
  assert.equal(pl.skipped, 1);
  assert.equal(plan(slotP({ width: 10, concentric: concentric({ step: 4 }) }), 'slot').list.length, 1);
});

test('arc slot: offset widens about the same arc, and every arc stays valid', () => {
  const p = arcP({ cutType: 'outer', concentric: concentric({ direction: 'outside', step: 10, copies: 5 }) });
  const pl = plan(p, 'slot');
  // Past 80 wide the ends of the 90 deg arc would meet.
  assert.deepEqual(pl.list.map(e => e.params.width), [20, 40, 60, 80]);
  assert.equal(pl.skipped, 2);
  pl.list.forEach(e => assert.equal(e.params.radius, 60));
  const g = gen.generateSlotProgram(p);
  g.split('\n').filter(l => /^G[23] /.test(l)).forEach(l => {
    const i = parseFloat(/I(-?[\d.]+)/.exec(l)[1]), j = parseFloat(/J(-?[\d.]+)/.exec(l)[1]);
    assert.ok(Math.hypot(i, j) > 1, l);
  });
});

test('slot ratio scales the length, width and arc radius about its origin', () => {
  const s = plan(slotP({ concentric: concentric({ stepMode: 'ratio', step: 50, copies: 1 }) }), 'slot').list;
  assert.deepEqual(s.map(e => [e.params.width, e.params.length]), [[10, 50], [20, 100]]);
  const a = plan(arcP({ concentric: concentric({ stepMode: 'ratio', step: 50, copies: 1 }) }), 'slot').list;
  assert.deepEqual(a.map(e => [e.params.width, e.params.radius]), [[10, 30], [20, 60]]);
  const c = plan(arcP({ arcMode: 'chord', chord: 80, rise: 20, concentric: concentric({ stepMode: 'ratio', step: 50, copies: 1 }) }), 'slot').list;
  assert.deepEqual(c.map(e => [e.params.chord, e.params.rise]), [[40, 10], [80, 20]]);
});

test('slot: not with Center, Pocket or a Grid; the origin takes in the copies', () => {
  const on = concentric({ direction: 'outside', step: 10, copies: 1 });
  for (const o of [{ cutType: 'center' }, { cutType: 'clearing' }, { pattern: { enabled: true, style: 'grid', countX: 2, countY: 2, spacingX: 50, spacingY: 50 } }]) {
    assert.doesNotMatch(gen.generateSlotProgram(slotP({ ...o, concentric: on })), /Concentric/);
  }
  // Front-left at the outside copy's corner: 120 x 40 around the 100 x 20 slot.
  const g = gen.generateSlotProgram(slotP({ cutType: 'outer', origin: 'front-left', concentric: on }));
  const ys = g.split('\n').filter(l => /^G[0123] X/.test(l)).map(l => parseFloat(/Y(-?[\d.]+)/.exec(l)[1]));
  near(Math.min(...ys), -1.5, 'front-most cut');
  near(gen.shapeOriginOffset('slot', slotP({ cutType: 'outer', origin: 'front-left', concentric: on })).x, -60, 'origin X');
});

// X0 Y0 at the front-left of everything cut: the shape and its copies,
// each at its own turn, worked out from their corners.
const frontLeft = (pts) => ({ x: Math.min(...pts.map(q => q.x)), y: Math.min(...pts.map(q => q.y)) });
const turned = (x, y, deg) => { const a = deg * Math.PI / 180; return { x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) }; };

test('origin: turning circle copies does not move X0 Y0', () => {
  const p = (turn) => ({ ...common, origin: 'front-left', diameter: 40, cutType: 'outer', concentric: concentric({ direction: 'outside', copies: 1, step: 5, turn }) });
  const o = gen.shapeOriginOffset('circle', p(45));
  near(o.x, -25, 'x'); near(o.y, -25, 'y');
});

test('origin: turned polygon copies sit on X0 Y0 at their corners', () => {
  const p = { ...common, origin: 'front-left', sides: 6, diameter: 40, cutType: 'outer', concentric: concentric({ direction: 'outside', copies: 1, step: 5, spacing: 'scale', turn: 30 }) };
  const pts = [];
  plan(p, 'polygon').list.forEach(ec => {
    const R = ec.params.radius != null ? ec.params.radius : ec.params.diameter / 2;
    for (let j = 0; j < 6; j++) { const a = Math.PI / 6 - Math.PI / 2 + j * Math.PI / 3 + ec.turn * Math.PI / 180; pts.push({ x: R * Math.cos(a) + ec.dx, y: R * Math.sin(a) + ec.dy }); }
  });
  const want = frontLeft(pts), o = gen.shapeOriginOffset('polygon', p);
  near(o.x, want.x, 'x'); near(o.y, want.y, 'y');
});

test('origin: shifted copies of a rectangle with a Start Angle', () => {
  const p = { ...common, origin: 'front-left', width: 40, height: 20, cornerRadius: 0, startAngleDeg: 30, cutType: 'outer',
    concentric: concentric({ direction: 'outside', copies: 2, step: 5, spacing: 'scale', shiftX: 10, turn: 15 }) };
  const pts = [];
  plan(p, 'rectangle').list.forEach(ec => {
    const w = ec.params.width / 2, h = ec.params.height / 2;
    [[-w, -h], [w, -h], [w, h], [-w, h]].forEach(([x, y]) => { const q = turned(x, y, 30 + ec.turn); pts.push({ x: q.x + ec.dx, y: q.y + ec.dy }); });
  });
  const want = frontLeft(pts), o = gen.shapeOriginOffset('rectangle', p);
  near(o.x, want.x, 'x'); near(o.y, want.y, 'y');
});

test('the header gives an outside ratio as each copy over the last', () => {
  const g = gen.generateCircleProgram({ ...common, diameter: 20, cutType: 'outer', concentric: concentric({ direction: 'outside', stepMode: 'ratio', step: 80, copies: 2 }) });
  assert.match(g, /\(Concentric copies: 2 outside, each 125% of the last\)/);
});

// Each copy at 3.6% is 28 times the last: the sixth was 400 million inches
// across, and checking its tabs ran out of memory.
const inch = makeQuickCutGenerator(true);
const SHAPES = {
  circle: ['generateCircleProgram', { diameter: 1.759 }],
  rectangle: ['generateRectangleProgram', { width: 1.759, height: 1.2, cornerRadius: 0 }],
  polygon: ['generatePolygonProgram', { diameter: 1.759, sides: 6 }],
  star: ['generatePolygonProgram', { kind: 'star', diameter: 1.759, innerDiameter: 0.7, sides: 5 }],
  slot: ['generateSlotProgram', { width: 0.5, length: 1.759 }]
};
const inchCut = { ...common, bitDiameter: 0.2, depth: 0.19, depthOfCut: 0.06, cutType: 'outer', tabs: { enabled: true, count: 2, width: 0.24, height: 0.07 } };
for (const [shape, [fn, size]] of Object.entries(SHAPES)) {
  test(`${shape}: outside ratio copies past the biggest size are left out, not written`, () => {
    for (const [step, copies] of [[3.6, 6], [50, 50], [1, 50]]) {
      const p = { ...inchCut, ...size, concentric: concentric({ direction: 'outside', stepMode: 'ratio', step, copies }) };
      const { list, tooBig, skipped } = plan2(p, shape);
      assert.equal(list.length - 1 + tooBig, copies, 'every copy is cut or counted');
      assert.equal(skipped, 0);
      assert.ok(tooBig > 0);
      const g = inch[fn](p);
      assert.match(g, new RegExp(`\\(Concentric copies over 200inch, left out: ${tooBig}\\)`));
      const nums = g.split('\n').filter(l => /^G[0123] /.test(l)).join(' ').match(/[XY]\S+/g);
      nums.forEach(w => assert.match(w, /^[XY]-?\d+\.\d+$/));
      assert.ok(Math.max(...nums.map(w => Math.abs(parseFloat(w.slice(1))))) <= 101, 'inside 200 in and the bit');
      assert.match(g, /; Tab/);
    }
  });
}
function plan2(p, shape) { return inch.concentricPlan(p, shape, inch.concentricFits(shape)); }

test('a copy at the biggest size is still cut; a gentle arc slot counts its own length', () => {
  const c = (diameter) => plan({ ...common, diameter, cutType: 'outer', concentric: concentric({ direction: 'outside', stepMode: 'ratio', step: 50, copies: 1 }) }, 'circle');
  assert.equal(c(2500).list.length, 2);
  assert.equal(c(2500.1).tooBig, 1);
  // Radius 4000 through 2 degrees is only 140 long.
  const s = { ...common, slotType: 'arc', radius: 4000, sweepDeg: 2, startAngleDeg: 0, width: 20, cutType: 'outer', concentric: concentric({ direction: 'outside', stepMode: 'ratio', step: 80, copies: 2 }) };
  assert.equal(plan(s, 'slot').list.length, 3);
});

test('tabs on a huge outline are checked near the tabs only', () => {
  const R = 5e6, t = Date.now();
  const segs = [{ type: 'arc', cx: 0, cy: 0, r: R, a0: 0, a1: 2 * Math.PI, len: 2 * Math.PI * R }];
  assert.equal(gen.tabIntervals(segs, { count: 4, width: 6, height: 2 }, 3).length, 4);
  assert.ok(Date.now() - t < 1000);
});

// The path near a tab, on an arc: found whichever way round the arc runs, and
// however many turns its angles are written with.
test('an arc passing close to a tab drops it, in either direction and across 0 degrees', () => {
  const r = 3, R = 100, tabs = { count: 1, width: 6, height: 2 };
  // A straight edge beside the arc's rightmost point, its middle at angle 0.
  const left = (gap, a0, a1) => gen.tabIntervals([
    { type: 'line', x0: R + gap, y0: -80, x1: R + gap, y1: 80, len: 160 },
    { type: 'arc', cx: 0, cy: 0, r: R, a0, a1, len: R * Math.abs(a1 - a0) }
  ], tabs, 2 * r).length;
  const T = 2 * Math.PI;
  const arcs = [[-0.5, 0.5], [0.5, -0.5], [0.02, 0.9], [-0.02, -0.9], [0.9, 0.02], [-0.9, -0.02], [0, T], [T, 0]];
  for (const [a0, a1] of arcs) for (const turns of [-2, -1, 0, 1, 3]) {
    const at = `${a0} to ${a1}, ${turns} turns on`;
    assert.equal(left(4, a0 + turns * T, a1 + turns * T), 0, `cut through: ${at}`);
    assert.equal(left(9, a0 + turns * T, a1 + turns * T), 1, `clear of it: ${at}`);
  }
  // Nothing of the arc near the tab: it holds.
  assert.equal(left(4, 0.2, 1), 1);
});

test('the size limit leaves inside copies alone, and is named when no copy fits', () => {
  const inside = (o, shape) => plan({ ...common, ...o, cutType: 'inner', concentric: concentric({ copies: 3, step: 5 }) }, shape);
  // 4900 across the flats is 5658 across the points; the arc's circle is 5200.
  assert.equal(inside({ sides: 6, sizeMode: 'flats', sizeValue: 4900, diameter: 4900 / Math.cos(Math.PI / 6) }, 'polygon').list.length, 4);
  assert.equal(inside({ slotType: 'arc', radius: 2600, sweepDeg: 118, startAngleDeg: 0, width: 60 }, 'slot').list.length, 4);
  for (const [shape, [fn, size]] of Object.entries(SHAPES)) {
    const big = Object.fromEntries(Object.entries(size).map(([k, v]) => [k, typeof v === 'number' && k !== 'sides' ? v * 2 : v]));
    const g = inch[fn]({ ...inchCut, ...big, concentric: concentric({ direction: 'outside', stepMode: 'ratio', step: 1, copies: 1 }) });
    assert.match(g, /\(Concentric copies over 200inch, left out: 1\)/, shape);
  }
});

// Cut Direction (Climb / Conventional) on the shapes: Rectangle and its
// kinds, Circle, Polygon, Star and Slot.
//
// Every lap is built counter-clockwise. With the spindle clockwise (M3)
// that's a climb cut inside a shape (inner, clearing) and a conventional
// cut around a part (outer). params.cutDirection turns the lap clockwise
// where the other one is asked for: the same path, tabs and depths, the
// other way round. Without it the program is what it always was.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const g = makeQuickCutGenerator(false);
const common = {
  origin: 'center', bitDiameter: 6, depth: 6, depthOfCut: 2,
  feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
};
const P = (o) => Object.assign({}, common, o);

// Every feed move as points about `step` apart, with its Z, and whether
// it's on a holding tab (from a "; Tab" line to the next Z move).
function trace(gcode, step) {
  step = step || 0.25;
  let x = 0, y = 0, z = 0, onTab = false, worstArc = 0;
  const pts = [], tabs = [];
  for (const raw of gcode.split('\n')) {
    const tab = /; Tab/.test(raw);
    const line = raw.replace(/\(.*?\)/g, '').replace(/;.*/, '').trim();
    const m = line.match(/^G0*([0123])\b/);
    if (!m) continue;
    const word = (w) => { const r = line.match(new RegExp('(?<![A-Z])' + w + '(-?\\d+\\.?\\d*)')); return r ? parseFloat(r[1]) : null; };
    const nx = word('X') ?? x, ny = word('Y') ?? y, nz = word('Z') ?? z;
    const kind = +m[1];
    if (word('Z') !== null) onTab = tab;
    if (kind === 0) { x = nx; y = ny; z = nz; if (nx !== null) pts.push(null); continue; }
    const add = (px, py, pz) => { pts.push([px, py, pz]); if (onTab) tabs.push([px, py]); };
    if (kind === 1) {
      const n = Math.max(1, Math.ceil(Math.hypot(nx - x, ny - y) / step));
      for (let k = 1; k <= n; k++) add(x + (nx - x) * k / n, y + (ny - y) * k / n, z + (nz - z) * k / n);
    } else {
      const cx = x + word('I'), cy = y + word('J'), r = Math.hypot(x - cx, y - cy);
      worstArc = Math.max(worstArc, Math.abs(r - Math.hypot(nx - cx, ny - cy)));
      const a0 = Math.atan2(y - cy, x - cx);
      let sweep = Math.atan2(ny - cy, nx - cx) - a0;
      if (kind === 3 && sweep <= 1e-9) sweep += 2 * Math.PI;
      if (kind === 2 && sweep >= -1e-9) sweep -= 2 * Math.PI;
      const n = Math.max(2, Math.ceil(Math.abs(sweep) * r / step));
      for (let k = 1; k <= n; k++) add(cx + r * Math.cos(a0 + sweep * k / n), cy + r * Math.sin(a0 + sweep * k / n), z + (nz - z) * k / n);
    }
    x = nx; y = ny; z = nz;
  }
  // Twice the area the feed moves sweep about their middle: positive
  // counter-clockwise. A ramp out and back along the path adds nothing.
  // Rapids (the nulls) join nothing.
  const cut = pts.filter(Boolean);
  const mx = cut.reduce((t, p) => t + p[0], 0) / cut.length, my = cut.reduce((t, p) => t + p[1], 0) / cut.length;
  let turn = 0;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i - 1] && pts[i]) turn += (pts[i - 1][0] - mx) * (pts[i][1] - my) - (pts[i][0] - mx) * (pts[i - 1][1] - my);
  }
  return { pts: cut, tabs, turn, minZ: Math.min(...cut.map(p => p[2])), worstArc };
}

// How far the farthest point of `a` is from `b`.
function apart(a, b) {
  const cells = new Map(), key = (i, j) => i + ',' + j;
  for (const q of b) {
    const k = key(Math.floor(q[0]), Math.floor(q[1]));
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(q);
  }
  let worst = 0;
  for (const p of a) {
    let best = 9;
    const ci = Math.floor(p[0]), cj = Math.floor(p[1]);
    for (let i = ci - 1; i <= ci + 1; i++) for (let j = cj - 1; j <= cj + 1; j++) {
      for (const q of cells.get(key(i, j)) || []) { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d < best) best = d; }
    }
    if (best > worst) worst = best;
  }
  return worst;
}

const CASES = [
  ['rectangle', 'generateRectangleProgram', { width: 80, height: 50, cornerRadius: 0 }],
  ['rectangle, rounded and turned, tabs', 'generateRectangleProgram', { width: 80, height: 50, cornerRadius: 8, startAngleDeg: 30, tabs: { count: 4, width: 6, height: 2 } }],
  ['rectangle, dog-bone', 'generateRectangleProgram', { width: 80, height: 50, cornerRadius: 0, cornerRelief: 'dogbone', tabs: { count: 4, width: 6, height: 2 } }],
  ['rectangle, T-bone', 'generateRectangleProgram', { width: 80, height: 50, cornerRadius: 0, cornerRelief: 'tbone' }],
  ['rectangle pattern', 'generateRectangleProgram', { width: 40, height: 30, cornerRadius: 4, pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 2, xDist: 70, yDist: 60 } }],
  ['trapezoid, tabs', 'generateRectangleProgram', { kind: 'trapezoid', width: 90, height: 50, topWidth: 50, topAlign: 'center', cornerRadius: 0, tabs: { count: 4, width: 6, height: 2 } }],
  ['triangle, tabs', 'generateRectangleProgram', { kind: 'triangle', triangle: { base: 100, left: 80, right: 60 }, cornerRadius: 0, tabs: { count: 3, width: 6, height: 2 } }],
  ['triangle, rounded', 'generateRectangleProgram', { kind: 'triangle', triangle: { base: 100, left: 80, right: 60 }, cornerRadius: 6 }],
  ['ellipse', 'generateRectangleProgram', { kind: 'ellipse', width: 120, height: 60, cornerRadius: 0 }],
  ['arch', 'generateRectangleProgram', { kind: 'arch', width: 80, height: 100, archRise: 40, archStyle: 'round', cornerRadius: 0 }],
  ['circle', 'generateCircleProgram', { diameter: 60 }],
  ['circle, tabs', 'generateCircleProgram', { diameter: 60, tabs: { count: 3, width: 6, height: 2 } }],
  ['circle, concentric', 'generateCircleProgram', { diameter: 80, concentric: { enabled: true, copies: 2, direction: 'inside', stepMode: 'distance', step: 15, spacing: 'offset' } }],
  ['polygon', 'generatePolygonProgram', { sides: 6, diameter: 60, startAngleDeg: 10 }],
  ['polygon, rounded, tabs', 'generatePolygonProgram', { sides: 5, diameter: 80, startAngleDeg: 0, cornerRadius: 8, tabs: { count: 5, width: 5, height: 2 } }],
  ['polygon, dog-bone', 'generatePolygonProgram', { sides: 6, diameter: 80, startAngleDeg: 0, cornerRelief: 'dogbone' }],
  ['star, tabs', 'generatePolygonProgram', { kind: 'star', sides: 5, diameter: 120, radius: 60, innerDiameter: 60, startAngleDeg: 0, cornerRadius: 0, tabs: { count: 5, width: 5, height: 2 } }],
  ['slot', 'generateSlotProgram', { slotType: 'straight', length: 80, width: 20, angleDeg: 25 }],
  ['slot, tabs', 'generateSlotProgram', { slotType: 'straight', length: 80, width: 30, angleDeg: 0, tabs: { count: 2, width: 6, height: 2 } }],
  ['arc slot', 'generateSlotProgram', { slotType: 'arc', radius: 50, startAngleDeg: 20, sweepDeg: 110, width: 24 }],
  ['rectangle chamfer', 'generateRectangleProgram', { width: 80, height: 50, cornerRadius: 0, chamfer: { width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 1 } }],
  ['circle chamfer', 'generateCircleProgram', { diameter: 60, chamfer: { width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 1 } }],
  ['polygon chamfer', 'generatePolygonProgram', { sides: 6, diameter: 60, startAngleDeg: 0, chamfer: { width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 1 } }],
  ['slot chamfer', 'generateSlotProgram', { slotType: 'straight', length: 80, width: 20, angleDeg: 0, chamfer: { width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 1 } }]
];
// Pockets aren't made on these.
const NO_POCKET = /star|chamfer|concentric/;

test('cut direction: counter-clockwise is climb inside a shape, conventional around a part; the other one is the same cut clockwise', () => {
  let checked = 0;
  for (const [name, fn, shape] of CASES) {
    for (const cutType of ['outer', 'inner', 'clearing']) {
      if (cutType === 'clearing' && NO_POCKET.test(name)) continue;
      const tag = name + ' / ' + cutType;
      const before = g[fn](P(Object.assign({}, shape, { cutType })));
      if (/nothing to cut|WARNING: (?!only|tabs)/.test(before)) assert.fail(tag + ': the case cuts nothing\n' + before.split('\n').filter(l => /WARNING/.test(l)).join('\n'));
      const ccwWord = cutType === 'outer' ? 'conventional' : 'climb', cwWord = cutType === 'outer' ? 'climb' : 'conventional';
      // Counter-clockwise, as ever: not a byte changes.
      // (but for the header line that names it)
      const same = g[fn](P(Object.assign({}, shape, { cutType, cutDirection: ccwWord })));
      assert.ok(same.includes('\n(Cut Direction: ' + ccwWord + ')\n'), tag + ': named in the header');
      assert.equal(same.replace('(Cut Direction: ' + ccwWord + ')\n', ''), before, tag + ': ' + ccwWord + ' is the old program');
      const turnedCode = g[fn](P(Object.assign({}, shape, { cutType, cutDirection: cwWord })));
      assert.notEqual(turnedCode, before, tag + ': ' + cwWord + ' changes the program');
      assert.ok(!/NaN|undefined/.test(turnedCode), tag + ': clean numbers');
      const a = trace(before), b = trace(turnedCode);
      assert.ok(a.turn > 0, tag + ': the old program goes counter-clockwise (' + a.turn.toFixed(1) + ')');
      assert.ok(b.turn < 0, tag + ': ' + cwWord + ' goes clockwise (' + b.turn.toFixed(1) + ')');
      // A pocket's steps from ring to ring are the same moves either way,
      // so its two sums differ by what those sweep.
      assert.ok(Math.abs(a.turn + b.turn) < (cutType === 'clearing' ? 0.1 : 0.02) * a.turn + 1, tag + ': as much of it, the other way (' + a.turn.toFixed(1) + ' / ' + b.turn.toFixed(1) + ')');
      assert.ok(Math.abs(a.minZ - b.minZ) < 1e-9, tag + ': as deep');
      assert.ok(apart(a.pts, b.pts) < 0.3 && apart(b.pts, a.pts) < 0.3, tag + ': over the same path (' + apart(a.pts, b.pts).toFixed(3) + ' / ' + apart(b.pts, a.pts).toFixed(3) + ')');
      assert.equal(a.tabs.length > 0, b.tabs.length > 0, tag + ': tabs either way');
      if (a.tabs.length) assert.ok(apart(a.tabs, b.tabs) < 0.3 && apart(b.tabs, a.tabs) < 0.3, tag + ': the tabs stay where they were (' + apart(a.tabs, b.tabs).toFixed(3) + ' / ' + apart(b.tabs, a.tabs).toFixed(3) + ')');
      assert.ok(b.worstArc < 0.002, tag + ': arcs within grblHAL tolerance (' + b.worstArc + ')');
      assert.ok(/^G2 /m.test(turnedCode) || !/^G3 /m.test(before), tag + ': arcs turn clockwise');
      checked++;
    }
  }
  assert.ok(checked > 60, 'cases checked: ' + checked);
});

test('cut direction: a centre-line slot has a wall each side and is left alone', () => {
  const slot = P({ slotType: 'straight', length: 80, width: 6, angleDeg: 0, cutType: 'center' });
  const before = g.generateSlotProgram(slot);
  assert.equal(g.generateSlotProgram(Object.assign({}, slot, { cutDirection: 'climb' })), before);
  assert.equal(g.generateSlotProgram(Object.assign({}, slot, { cutDirection: 'conventional' })), before);
});

test('cut direction: inches too, within arc tolerance', () => {
  const gi = makeQuickCutGenerator(true);
  const p = { origin: 'center', width: 4, height: 2, cornerRadius: 0.5, cutType: 'outer', bitDiameter: 0.25, depth: 0.5, depthOfCut: 0.125,
    feedRate: 60, plungeFeedRate: 20, spindleRpm: 15000, spindleDelay: 1, tabs: { count: 4, width: 0.25, height: 0.125 }, cutDirection: 'climb' };
  const t = trace(gi.generateRectangleProgram(p), 0.01);
  assert.ok(t.turn < 0, 'clockwise');
  assert.ok(t.worstArc < 0.00008, String(t.worstArc));
  const c = trace(gi.generateCircleProgram(Object.assign({}, p, { diameter: 3 })), 0.01);
  assert.ok(c.turn < 0 && c.worstArc < 0.00008, c.turn + ' ' + c.worstArc);
});

test('config.html carries the same cut direction code as lib/quickcut-gcode.cjs', () => {
  const fs = require('node:fs'), path = require('node:path');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'quickcut-gcode.cjs'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  const body = (src, name, pad) => {
    const from = src.indexOf('\n' + pad + '  function ' + name + '(');
    assert.ok(from >= 0, name);
    const rest = src.slice(from + 1), to = rest.search(new RegExp('\\n' + pad + '  \\}\\n'));
    // The code only: the two copies' comments differ here and there.
    return rest.slice(0, to).split('\n').map(l => l.slice(pad.length)).filter(l => l.trim() && !/^\s*\/\//.test(l)).join('\n');
  };
  for (const name of ['cutsClockwise', 'lapWay', 'tabsWay', 'arcWord', 'emitOneRectangle', 'emitOneRectangleClearing', 'emitOneCircle',
    'emitOneCircleChamfer', 'emitOneCircleClearing', 'emitChamferPasses', 'emitOnePolygon',
    'emitOnePolygonClearingRounded', 'emitOneTrapezoid', 'emitOneTrapezoidClearing', 'emitOneSlot']) {
    assert.equal(body(html, name, '  '), body(lib, name, ''), name);
  }
  // Its ring-step lines are ordered differently in the page's copy: the
  // lines that turn it are the same.
  const turning = (src) => src.split('\n').filter(l => /\bcw\b|relieved/.test(l)).join('\n');
  assert.equal(turning(body(html, 'emitOnePolygonClearing', '  ')), turning(body(lib, 'emitOnePolygonClearing', '')));
  assert.ok(turning(body(lib, 'emitOnePolygonClearing', '')).split('\n').length >= 4);
});

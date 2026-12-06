// Shift (inset { x, y, to: 'shift' }): the origin point lands at X, Y from
// X0 Y0 (+X right, +Y back), from any origin point, the center too.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const base = { depth: 1, depthOfCut: 1, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 0,
  stepoverPct: 40, bitDiameter: 4, diameter: 20, cutType: 'inner' };

function center(prog) {
  const xy = [...prog.matchAll(/X(-?[\d.]+)\s*Y(-?[\d.]+)/g)].map(m => [+m[1], +m[2]]);
  const mid = (k) => (Math.min(...xy.map(v => v[k])) + Math.max(...xy.map(v => v[k]))) / 2;
  return [+mid(0).toFixed(3), +mid(1).toFixed(3)];
}

test('Shift from the center dot puts the circle center at X, Y', () => {
  const g = makeQuickCutGenerator(false);
  const out = g.generateCircleProgram({ ...base, origin: 'center', inset: { x: 30, y: -12.5, to: 'shift' } });
  assert.deepEqual(center(out), [30, -12.5]);
  assert.match(out, /\(Origin: center, shifted X 30mm Y -12\.5mm\)/);
});

test('Shift from a corner matches the Inset with signs, and works from every dot', () => {
  const g = makeQuickCutGenerator(false);
  const inset = center(g.generateCircleProgram({ ...base, origin: 'front-left', inset: 10 }));
  const shift = center(g.generateCircleProgram({ ...base, origin: 'front-left', inset: { x: 10, y: 10, to: 'shift' } }));
  assert.deepEqual(shift, inset);
  assert.deepEqual(center(g.generateCircleProgram({ ...base, origin: 'back-right', inset: { x: -5, y: -5, to: 'shift' } })), [-15, -15]);
  // An edge-middle dot moves along its edge too (an Inset can't).
  assert.deepEqual(center(g.generateCircleProgram({ ...base, origin: 'back-center', inset: { x: 7, y: 0, to: 'shift' } })), [7, -10]);
  assert.deepEqual(center(g.generateCircleProgram({ ...base, origin: 'shape-center', inset: { x: 3, y: 4, to: 'shift' } })), [3, 4]);
});

test('Shift moves a whole pattern by its center, in inches too', () => {
  const g = makeQuickCutGenerator(true);
  const pattern = { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 2, yDist: 2, spacing: 'spacing' };
  const p = { ...base, diameter: 0.75, bitDiameter: 0.25, pattern, origin: 'center' };
  const [cx, cy] = center(g.generateCircleProgram(p));
  const [sx, sy] = center(g.generateCircleProgram({ ...p, inset: { x: 1.5, y: 0.25, to: 'shift' } }));
  assert.equal(+(sx - cx).toFixed(4), 1.5);
  assert.equal(+(sy - cy).toFixed(4), 0.25);
});

test('an Inset under a center origin still does nothing; Shift 0, 0 is no shift', () => {
  const g = makeQuickCutGenerator(false);
  const plain = g.generateCircleProgram({ ...base, origin: 'center' });
  assert.equal(g.generateCircleProgram({ ...base, origin: 'center', inset: 10 }), plain);
  assert.equal(g.generateCircleProgram({ ...base, origin: 'center', inset: { x: 0, y: 0, to: 'shift' } }), plain);
});

test('the dialog: Circle offers Shift, saved as to: shift, and it converts on a mode change', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  // Shift with X and Y apart, or kept equal by the lock (both: true).
  assert.match(html, /<option value="shift-both">Shift<\/option>/);
  assert.match(html, /<option value="shift">Shift XY<\/option>/);
  assert.match(html, /if \(insetShiftMode\(prefix\)\) return \{ x: x, y: y, to: 'shift', both: !insetSplit\(prefix\) \};/);
  assert.match(html, /if \(v\.to === 'shift'\) \{ out\.to = 'shift'; out\.both = !!v\.both; \}/);
  assert.match(html, /value = shift \? \(split \? 'shift' : 'shift-both'\)/);
  assert.match(html, /if \(insetKind\(was\) !== insetKind\(mode\)\) convertInsetTo\(prefix, was, mode\);/);
});

// Rectangle, Polygon and Slot offer Shift too: from any origin point the
// whole program moves by X, Y, nothing else changes, and the header says so.
test('Shift on Rectangle, Polygon and Slot moves the whole program by X, Y', () => {
  const g = makeQuickCutGenerator(false);
  const common = { depth: 2, depthOfCut: 1, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 0, bitDiameter: 3 };
  const jobs = [
    ['rectangle', (o) => g.generateRectangleProgram({ ...common, width: 40, height: 25, cornerRadius: 3, cutType: 'outer', ...o })],
    ['polygon', (o) => g.generatePolygonProgram({ ...common, sides: 6, radius: 15, diameter: 30, cutType: 'outer', ...o })],
    ['slot', (o) => g.generateSlotProgram({ ...common, slotType: 'straight', length: 30, width: 8, cutType: 'inner', ...o })]
  ];
  const words = (prog) => prog.split('\n').filter(l => !/^\s*[;(]/.test(l)).map(l => ({
    x: (/X(-?[\d.]+)/.exec(l) || [])[1], y: (/Y(-?[\d.]+)/.exec(l) || [])[1], rest: l.replace(/[XY]-?[\d.]+/g, '') }));
  for (const [name, make] of jobs) {
    for (const origin of ['center', 'front-left', 'back-right']) {
      const a = words(make({ origin })), out = make({ origin, inset: { x: 7, y: -3, to: 'shift' } }), b = words(out);
      assert.equal(a.length, b.length, name);
      let moved = 0;
      a.forEach((w, i) => {
        assert.equal(b[i].rest, w.rest, name + ' ' + origin + ' line ' + i);
        if (w.x != null) { assert.ok(Math.abs(+b[i].x - +w.x - 7) < 0.002, name + ' X'); moved++; }
        if (w.y != null) { assert.ok(Math.abs(+b[i].y - +w.y + 3) < 0.002, name + ' Y'); moved++; }
      });
      assert.ok(moved > 4, name);
      assert.match(out, /shifted X 7mm Y -3mm/, name);
    }
  }
});

test('the dialog: Rectangle, Polygon and Slot offer Shift too (Drill and Keyhole not yet)', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  for (const p of ['rect', 'circ', 'poly', 'slt']) {
    const sel = new RegExp('id="qc-' + p + '-inset-mode"[\\s\\S]*?</select>').exec(html)[0];
    assert.match(sel, /<option value="shift-both">Shift<\/option>/, p);
    assert.match(sel, /<option value="shift">Shift XY<\/option>/, p);
  }
  for (const p of ['key', 'drl']) assert.doesNotMatch(new RegExp('id="qc-' + p + '-inset-mode"[\\s\\S]*?</select>').exec(html)[0], /shift/, p);
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

// nothingToCut says so exactly when the program has nothing but a
// "nothing to cut" warning for the shape's size, for every shape and kind.
const base = { depth: 2, depthOfCut: 1, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 0,
  mistM7: false, floodM8: false, origin: 'center', stepoverPct: 40 };
const sizes = [2, 3.9, 4, 4.01, 5, 8, 20];
function cases() {
  const out = [];
  for (const cutType of ['inner', 'clearing', 'outer']) for (const a of sizes) for (const b of [4, 20]) {
    out.push(['circle', 'generateCircleProgram', { diameter: a, cutType }]);
    out.push(['polygon', 'generatePolygonProgram', { diameter: a, sides: 6, cutType }]);
    out.push(['polygon', 'generatePolygonProgram', { kind: 'star', diameter: a * 2, innerDiameter: a, sides: 5, cutType }]);
    out.push(['rectangle', 'generateRectangleProgram', { kind: 'rectangle', width: a, height: b, cutType }]);
    out.push(['rectangle', 'generateRectangleProgram', { kind: 'rectangle', width: b, height: a, cornerRadius: 1, cutType }]);
    out.push(['rectangle', 'generateRectangleProgram', { kind: 'ellipse', width: a, height: b, cutType }]);
    out.push(['rectangle', 'generateRectangleProgram', { kind: 'trapezoid', width: b, topWidth: a, height: a, cutType }]);
    out.push(['rectangle', 'generateRectangleProgram', { kind: 'arch', width: a, height: b, archRise: a / 2, cutType }]);
  }
  return out;
}

for (const imperial of [false, true]) {
  test('nothingToCut matches the programs (' + (imperial ? 'inch' : 'mm') + ')', () => {
    const g = makeQuickCutGenerator(imperial);
    let empty = 0, n = 0;
    for (const [shape, fn, p] of cases()) {
      const params = Object.assign({}, base, p, { bitDiameter: 4 });
      if (imperial) for (const k of ['diameter', 'innerDiameter', 'width', 'height', 'topWidth', 'bitDiameter', 'depth', 'depthOfCut', 'cornerRadius'])
        if (params[k] != null) params[k] = params[k] / 25.4;
      const prog = g[fn](params);
      const warned = /(smaller than tool diameter|too small for the bit); nothing to cut/.test(prog);
      assert.equal(g.nothingToCut(shape, params), warned, shape + ' ' + JSON.stringify(p));
      if (warned) empty++;
      n++;
    }
    assert.ok(empty > 20 && empty < n - 20, 'both kinds of case covered: ' + empty + ' of ' + n);
  });
}

test('the 4 mm hole with a 4 mm bit is refused, a hair bigger is not', () => {
  const g = makeQuickCutGenerator(false);
  assert.equal(g.nothingToCut('circle', { diameter: 4, bitDiameter: 4, cutType: 'clearing' }), true);
  assert.equal(g.nothingToCut('circle', { diameter: 4.01, bitDiameter: 4, cutType: 'clearing' }), false);
  assert.equal(g.nothingToCut('circle', { diameter: 4, bitDiameter: 4, cutType: 'outer' }), false);
  // A chamfer chamfers an existing cut: not this check.
  assert.equal(g.nothingToCut('circle', { diameter: 4, bitDiameter: 4, cutType: 'inner', chamfer: { width: 1 } }), false);
});

test('the dialog refuses it at the size field', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  assert.match(html, /nothingToCut\(state\.currentTab, params\)/);
  assert.match(html, /qc-\(circ-diameter\|poly-diameter\|rect-width\|rect-height\)/);
});

// cos(60 deg) is 0.5000000000000001: a triangle two bits across left a 2e-16
// path radius, cut as a bit-sized hole, and Clearing with a corner radius threw.
test('a polygon whose inner circle is the bit (or a hair over) is nothing to cut, and never throws', () => {
  for (const imperial of [false, true]) {
    const g = makeQuickCutGenerator(imperial);
    for (const bit of imperial ? [0.125, 0.25, 0.5] : [3.175, 6, 6.35, 12.7]) {
      for (const sides of [3, 4, 5, 6, 7, 8, 12]) {
        for (const over of [0, 1e-12, 1e-9]) {
          const diameter = 2 * (bit / 2 + over) / Math.cos(Math.PI / sides);
          for (const cutType of ['inner', 'clearing']) for (const cornerRadius of [0, bit / 16, bit / 8]) {
            const p = { ...base, bitDiameter: bit, diameter, sides, cutType, cornerRadius };
            assert.equal(g.nothingToCut('polygon', p), true, JSON.stringify(p));
            let out;
            assert.doesNotThrow(() => { out = g.generatePolygonProgram(p); }, JSON.stringify(p));
            assert.match(out, /nothing to cut/);
          }
        }
      }
    }
  }
});

test('the dialog: no size check on a star (Inner Diameter has it), the short side flagged, hidden fields not counted', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  assert.match(html, /state\.currentTab === 'polygon' && polyKind\(\) === 'star'\) return null;/);
  assert.match(html, /params\.height < narrowest \? 'qc-rect-height' : 'qc-rect-width'/);
  assert.match(html, /sizeEl\.offsetParent !== null\) list\.push\(\{ id: size\.field/);
});

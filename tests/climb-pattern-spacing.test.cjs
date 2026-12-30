// How far a copy reaches (Gap, Overall, Inside and Outside Radius work from
// it) is the same whichever way round an Outside cut goes. A Climb lap's
// arcs run clockwise, and its ramp's rounded end kept a lap from closing:
// the reach came out as nothing, and the copies overlapped.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
const fn = (name) => { const a = html.indexOf('  function ' + name + '('); assert.ok(a > 0, name); return html.slice(a, html.indexOf('\n  }\n', a) + 5); };
const line = (start) => { const a = html.indexOf('  var ' + start); assert.ok(a > 0, start); return html.slice(a, html.indexOf(';\n', a) + 2); };
const NAMES = ['patternGeomParams', 'patternRadiusGeom', 'patternRadiusPart', 'patternRadiusPoint', 'patternRadiusSub', 'patternRadiusPartEdges',
  'patternRadiusFar', 'patternRadiusClear', 'patternRadiusInLoop', 'patternPartIndex', 'patternLoopIndex', 'patternLoopNear', 'offsetMove', 'traceProgram', 'pointSegmentDistance', 'onArc', 'pointArcDistance', 'patternPartDistance', 'patternCellRange', 'patternPartBox'];
const src = line('PATTERN_RADIUS_SHAPES =') + line('PATTERN_GAP_TABS =') + line('patternRadiusCache =') + line('PATTERN_RAY_COS =') + line('TRACE_WORDS =') + NAMES.map(fn).join('');
const reachOf = (imperial) => new Function('state', 'makeQuickCutGenerator', src + '\nreturn patternRadiusGeom;')({ isImperial: imperial }, makeQuickCutGenerator);

const SHAPES = {
  circle: ['circ', { diameter: 16 }, 8],
  'a 6-sided polygon': ['poly', { shape: 'polygon', sides: 6, diameter: 40, sizeMode: 'corners', cornerRadius: 0 }],
  rectangle: ['rect', { width: 30, height: 20, cornerRadius: 0 }, Math.hypot(15, 10)],
  'a rounded rectangle': ['rect', { width: 30, height: 20, cornerRadius: 4 }],
  slot: ['slt', { length: 40, width: 16, slotType: 'straight' }, 20],
  'a slot at 15 degrees': ['slt', { length: 38.1, width: 15.24, slotType: 'straight', angleDeg: 15 }, 19.05],
  'a slot at 97.5 degrees': ['slt', { length: 50.8, width: 12.7, slotType: 'straight', angleDeg: 97.5 }, 25.4],
  'a tiny ellipse': ['rect', { kind: 'ellipse', width: 9, height: 6 }, 4.5],
  'a small ellipse': ['rect', { kind: 'ellipse', width: 50.8, height: 25.4 }, 25.4],
};
for (const [name, [prefix, shape, half]] of Object.entries(SHAPES)) {
  for (const imperial of [false, true]) test(name + ', Outside, in ' + (imperial ? 'inches' : 'mm') + ': Climb reaches as far as Conventional', () => {
    const geom = reachOf(imperial), k = imperial ? 1 / 25.4 : 1;
    for (const bit of /ellipse/.test(name) ? [1.5875, 3.175] : [1.5875, 3, 3.175, 6, 6.35]) for (const passes of [1, 3]) {
      const own = Object.fromEntries(Object.entries(shape).map(([key, v]) => [key, typeof v === 'number' && key !== 'sides' && key !== 'angleDeg' ? v * k : v]));
      const run = (cutDirection) => geom(prefix, Object.assign({ cutType: 'outer', origin: 'center', depth: 6 * k, depthOfCut: 6 * k / passes, stepoverPct: 40,
        feedRate: 1000, plungeFeedRate: 300, spindleRpm: 18000, bitDiameter: bit * k, cutDirection, pattern: { enabled: false } }, own));
      const conv = run('conventional'), climb = run('climb'), at = bit + ' mm bit, ' + passes + ' passes';
      assert.ok(conv && climb, at);
      assert.ok(Math.abs(climb.reach - conv.reach) < 0.002 * k, at + ': ' + climb.reach + ' against ' + conv.reach);
      if (half) assert.ok(Math.abs(climb.reach - half * k) < 0.01 * k, at + ': ' + climb.reach + ' for ' + half * k);
    }
  });
}

// Where the machine may move (machineEnvelope, in config.html), as grblHAL
// sets its soft limits once homed, and Wasteboard Surfacing kept inside it.
// With hard limits on, grblHAL takes the homing pull-off off the ends at a
// switch; a Wasteboard path to the travel's edge stopped with a soft limit
// alarm there (on Trace, too).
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
const machineEnvelope = new Function('return ' + source('machineEnvelope'))();

const NAMES = 'Enable,Enable single axis commands,Homing on startup required,Set machine origin to 0,Two switches shares one input';
// $22 623 = homing on + origin at home (the Pi); 7 = homing on, no origin.
function fw({ origin = true, toMin = 3, hard = 0, pull = 2, x = 814, y = 1235, z = 158, names = NAMES } = {}) {
  const s = (value, extra) => Object.assign({ value: String(value) }, extra || {});
  const out = { '22': s(origin ? 623 : 7, { format: names }), '23': s(toMin), '21': s(hard), '27': s(pull),
                '130': s(x), '131': s(y) };
  if (z != null) out['132'] = s(z);
  return out;
}

test('hard limits off: the whole travel, placed by the homing settings', () => {
  assert.deepStrictEqual(machineEnvelope(fw({ origin: true, toMin: 3 })),
    { x: { min: 0, max: 814 }, y: { min: 0, max: 1235 }, z: { min: -158, max: 0 } });
  assert.deepStrictEqual(machineEnvelope(fw({ origin: true, toMin: 4 })),
    { x: { min: -814, max: 0 }, y: { min: -1235, max: 0 }, z: { min: 0, max: 158 } });
  assert.deepStrictEqual(machineEnvelope(fw({ origin: false, toMin: 3 })),
    { x: { min: -814, max: 0 }, y: { min: -1235, max: 0 }, z: { min: -158, max: 0 } });
});

test('hard limits on: the pull-off off each end at a switch, as grblHAL does', () => {
  // Origin at home: only the far end (home is 0, the switch is past it).
  assert.deepStrictEqual(machineEnvelope(fw({ origin: true, toMin: 3, hard: 1, pull: 2 })),
    { x: { min: 0, max: 812 }, y: { min: 0, max: 1233 }, z: { min: -156, max: 0 } });
  assert.deepStrictEqual(machineEnvelope(fw({ origin: true, toMin: 0, hard: 1, pull: 5 })),
    { x: { min: -809, max: 0 }, y: { min: -1230, max: 0 }, z: { min: -153, max: 0 } });
  // grbl's usual space: both ends.
  assert.deepStrictEqual(machineEnvelope(fw({ origin: false, toMin: 0, hard: 1, pull: 2 })),
    { x: { min: -812, max: -2 }, y: { min: -1233, max: -2 }, z: { min: -156, max: -2 } });
  // $21 is a bit field: Strict mode alone isn't Enable.
  assert.deepStrictEqual(machineEnvelope(fw({ hard: 2, pull: 2 })).x, { min: 0, max: 814 });
  assert.deepStrictEqual(machineEnvelope(fw({ hard: 3, pull: 2 })).x, { min: 0, max: 812 });
});

test('unknown when the settings don\'t tell: no grblHAL names, homing off, no travel', () => {
  assert.equal(machineEnvelope(fw({ names: '' })), null);
  assert.equal(machineEnvelope(Object.assign(fw(), { '22': { value: '0', format: NAMES } })), null);
  assert.equal(machineEnvelope(fw({ x: 0 })), null);
  assert.equal(machineEnvelope({}), null);
  assert.equal(machineEnvelope(null), null);
  assert.equal(machineEnvelope(fw({ z: null })).z, null);
});

// grblHAL's limits_set_work_envelope (machine_limits.c), transcribed: its
// max_travel is stored negative, and a set $23 bit homes toward the minimum.
function grblHalEnvelope(travel, origin, homesToMin, hard, pulloff) {
  const maxTravel = -travel, pull = hard ? pulloff : 0;
  if (origin) return homesToMin ? { min: 0, max: -(maxTravel + pull) } : { min: maxTravel + pull, max: 0 };
  return { min: maxTravel + pull, max: -pull };
}

test('Wasteboard with Bit Edge Past Travel stays inside grblHAL\'s soft limits, wherever X0 Y0 is', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const cases = [];
  for (const origin of [true, false]) for (const toMin of [0, 3]) for (const hard of [0, 1])
    for (const bit of [3, 25.4]) cases.push({ origin, toMin, hard, bit });
  for (const c of cases) {
    const mine = machineEnvelope(fw({ origin: c.origin, toMin: c.toMin, hard: c.hard, pull: 5, x: 800, y: 600 }));
    const env = { x: grblHalEnvelope(800, c.origin, c.toMin & 1, c.hard, 5), y: grblHalEnvelope(600, c.origin, c.toMin & 2, c.hard, 5) };
    const wco = { x: env.x.min + 7, y: env.y.min + 3 };
    // As the dialog passes it: the region and its corner from machineEnvelope.
    const g = gen({ mode: 'wasteboard', width: mine.x.max - mine.x.min, height: mine.y.max - mine.y.min, origin: 'front-left',
      pattern: 'zigzagY', stepoverPct: 40, depth: 0.5, depthOfCut: 0.5, bitDiameter: c.bit, feedRate: 2000, plungeFeedRate: 500,
      spindleRpm: 15000, travelMin: { x: mine.x.min, y: mine.y.min }, workOrigin: wco, pastTravel: true });
    let x = 0, y = 0;
    for (const line of g.split('\n')) {
      if (!/^G[0-3]\b/.test(line) || /G53/.test(line)) continue;
      const X = /X(-?[\d.]+)/.exec(line), Y = /Y(-?[\d.]+)/.exec(line);
      if (X) x = +X[1];
      if (Y) y = +Y[1];
      const mx = x + wco.x, my = y + wco.y, what = JSON.stringify(c) + ' ' + line;
      assert.ok(mx >= env.x.min - 1e-9 && mx <= env.x.max + 1e-9, 'X ' + mx + ' ' + what);
      assert.ok(my >= env.y.min - 1e-9 && my <= env.y.max + 1e-9, 'Y ' + my + ' ' + what);
    }
  }
});

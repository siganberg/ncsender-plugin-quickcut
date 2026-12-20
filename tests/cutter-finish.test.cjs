// Cutter Finish Pass: the depth passes run Finish Pass into the waste, then
// one conventional pass at full depth cuts the kept edge, so a mismatch
// between depth passes (Both Ways reverses the travel every pass) can't
// leave a step on it: only on the waste side.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

// Feed moves at depth: { z, perp (the cut line), from, to (along the feed axis) }.
function cuts(gcode, axis) {
  const out = []; let x = 0, y = 0, z = 0;
  for (const line of gcode.split('\n')) {
    if (!/^G[01] /.test(line)) continue;
    const w = (k) => { const m = line.match(new RegExp(k + '(-?[\\d.]+)')); return m ? parseFloat(m[1]) : null; };
    const nx = w('X') ?? x, ny = w('Y') ?? y, nz = w('Z') ?? z;
    if (/^G1/.test(line) && (nx !== x || ny !== y) && z < 0) {
      out.push(axis === 'x' ? { z, perp: y, from: x, to: nx } : { z, perp: x, from: y, to: ny });
    }
    x = nx; y = ny; z = nz;
  }
  return out;
}

const base = { targetSize: 63.5, cuttingLength: 412.75, depth: 21.514, depthOfCut: 10.76, bitDiameter: 6.35,
  feedRate: 2505, plungeFeedRate: 752, spindleRpm: 18000, toolNumber: 1 };

for (const imperial of [false, true]) {
  const gen = makeQuickCutGenerator(imperial);
  const k = imperial ? 1 / 25.4 : 1;
  for (const axis of ['x', 'y']) {
    for (const origin of axis === 'x' ? ['front', 'back'] : ['left', 'right']) {
      for (const cutDirection of ['conventional', 'climb', 'both']) {
        test(`cutter finish pass: ${imperial ? 'in' : 'mm'} ${axis} ${origin} ${cutDirection}`, () => {
          const p = Object.assign({}, base, { axis, origin, cutDirection, targetSize: base.targetSize * k, cuttingLength: base.cuttingLength * k,
            depth: base.depth * k, depthOfCut: base.depthOfCut * k, bitDiameter: base.bitDiameter * k, finishAllowance: 0.3 * k });
          const dir = origin === 'front' || origin === 'left' ? 1 : -1, r = p.bitDiameter / 2, tol = imperial ? 6e-5 : 6e-4;
          const list = cuts(gen.generateCutterProgram(p), axis);
          // The kept piece's edge, where each pass's bit edge reaches on the keep side.
          const keepEdge = (c) => dir * c.perp - r;
          const onEdge = list.filter((c) => Math.abs(keepEdge(c) - p.targetSize) < tol);
          assert.equal(onEdge.length, 1, 'one pass cuts the kept edge');
          const fin = onEdge[0];
          assert.ok(Math.abs(fin.z + p.depth) < 6e-4, "at full depth");
          for (const c of list) if (c !== fin) assert.ok(Math.abs(keepEdge(c) - (p.targetSize + p.finishAllowance)) < tol, 'depth passes leave the Finish Pass');
          assert.ok(list.indexOf(fin) === list.length - 1, 'finish pass last');
          // Conventional: the same way as a conventional program's first pass.
          const conv = cuts(gen.generateCutterProgram(Object.assign({}, p, { cutDirection: 'conventional', finishAllowance: 0 })), axis)[0];
          assert.equal(Math.sign(fin.to - fin.from), Math.sign(conv.to - conv.from), 'finish pass is conventional');
          // Depth passes reach full depth too.
          assert.ok(list.some((c) => c !== fin && Math.abs(c.z + p.depth) < 6e-4));
        });
      }
    }
  }
}

test('cutter: no Finish Pass is the program as before (every pass on the cut line)', () => {
  const gen = makeQuickCutGenerator(false);
  for (const finishAllowance of [undefined, 0]) {
    const p = Object.assign({ axis: 'y', origin: 'left', cutDirection: 'both' }, base, { finishAllowance });
    const list = cuts(gen.generateCutterProgram(p), 'y');
    assert.equal(list.length, 2);
    for (const c of list) assert.ok(Math.abs(c.perp - (63.5 + 3.175)) < 1e-6);
  }
});

test('cutter: a Finish Pass of the bit radius or more is ignored, with a warning', () => {
  const gen = makeQuickCutGenerator(false);
  const g = gen.generateCutterProgram(Object.assign({ axis: 'y', origin: 'left', cutDirection: 'both' }, base, { finishAllowance: 3.175 }));
  assert.match(g, /WARNING: Finish Pass ignored/);
  assert.equal(cuts(g, 'y').length, 2);
});

test('cutter: Target Size 0 puts the bit edge exactly on the line through the origin', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial), k = imperial ? 1 / 25.4 : 1;
    for (const [axis, origin, dir] of [['x', 'front', 1], ['x', 'back', -1], ['y', 'left', 1], ['y', 'right', -1]]) {
      for (const finishAllowance of [0, 0.3 * k]) {
        const p = Object.assign({}, base, { axis, origin, cutDirection: 'both', targetSize: 0, cuttingLength: base.cuttingLength * k,
          depth: base.depth * k, depthOfCut: base.depthOfCut * k, bitDiameter: base.bitDiameter * k, finishAllowance });
        const g = gen.generateCutterProgram(p);
        assert.doesNotMatch(g, /nothing to cut/);
        const list = cuts(g, axis), r = p.bitDiameter / 2, tol = imperial ? 6e-5 : 6e-4;
        assert.ok(list.length >= 2);
        const last = list[list.length - 1];
        assert.ok(Math.abs(dir * last.perp - r) < tol, 'kept edge on the origin line');
        for (const c of list) assert.ok(dir * c.perp - r > -tol, 'never past the origin line');
      }
    }
  }
});

test('cutter: a negative Target Size is still refused', () => {
  const g = makeQuickCutGenerator(false).generateCutterProgram(Object.assign({ axis: 'y', origin: 'left', cutDirection: 'both' }, base, { targetSize: -1 }));
  assert.match(g, /nothing to cut/);
});

// The finish pass's line is Finish Pass into what the depth passes left, so
// where it starts within reach of the stock (the far end, Cutting Length) it
// may only rapid to above the top, then plunge at the Plunge Rate. The near
// end is a radius and 2 mm out, beside the stock.
test('cutter finish pass: no rapid below the top where the stock may reach', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial), k = imperial ? 1 / 25.4 : 1;
    for (const axis of ['x', 'y']) for (const origin of axis === 'x' ? ['front', 'back'] : ['left', 'right'])
    for (const cutDirection of ['conventional', 'climb', 'both']) {
      const p = Object.assign({}, base, { axis, origin, cutDirection, targetSize: base.targetSize * k, cuttingLength: base.cuttingLength * k,
        depth: base.depth * k, depthOfCut: base.depthOfCut * k, bitDiameter: base.bitDiameter * k, finishAllowance: 0.3 * k });
      const g = gen.generateCutterProgram(p).split('\n'), at = g.findIndex((l) => /^\(Finish pass/.test(l));
      assert.ok(at > 0, 'has a finish pass');
      const start = g[at + 1].match(axis === 'x' ? /X(-?[\d.]+)/ : /Y(-?[\d.]+)/), along = parseFloat(start[1]);
      const rapidZ = parseFloat(g[at + 3].match(/^G0 Z(-?[\d.]+)/)[1]);
      assert.match(g[at + 4], /^G1 Z/, 'plunges at the Plunge Rate');
      if (along > 0) assert.ok(rapidZ > 0, `${axis} ${origin} ${cutDirection}: rapids to Z${rapidZ} at the far end`);
      else assert.ok(along < -p.bitDiameter / 2, 'near end beside the stock');
    }
  }
});

// A pen or drag knife doesn't bend away from the line: no finish pass, the
// program as with Finish Pass 0, and the header says why.
test('cutter finish pass: none for a pen or drag knife', () => {
  const gen = makeQuickCutGenerator(false);
  for (const toolType of ['pen', 'drag-knife']) {
    const p = Object.assign({}, base, { axis: 'x', origin: 'front', cutDirection: 'both', toolType, bitDiameter: 0.5, finishAllowance: 0.3 });
    const g = gen.generateCutterProgram(p);
    assert.doesNotMatch(g, /\(Finish pass/);
    assert.match(g, /Finish Pass: none, for a (pen|drag knife)/);
    assert.doesNotMatch(g, /WARNING: Finish Pass/);
    const strip = (s) => s.split('\n').filter((l) => !/Finish Pass/.test(l)).join('\n');
    assert.equal(strip(g), strip(gen.generateCutterProgram(Object.assign({}, p, { finishAllowance: 0 }))));
  }
});

// Grbl's line buffer: every line of a Cutter program, Finish Pass header
// included, is 79 characters or fewer, in mm and inch.
test('cutter finish pass: every line is 79 characters or fewer', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial), k = imperial ? 1 / 25.4 : 1;
    for (const finishAllowance of [0.3, 1.2345]) {
      const p = Object.assign({}, base, { axis: 'y', origin: 'left', cutDirection: 'both', targetSize: base.targetSize * k,
        cuttingLength: base.cuttingLength * k, depth: base.depth * k, depthOfCut: base.depthOfCut * k, bitDiameter: base.bitDiameter * k,
        finishAllowance: finishAllowance * k });
      for (const line of gen.generateCutterProgram(p).split('\n')) assert.ok(line.length <= 79, line.length + ': ' + line);
    }
  }
});

// Off unless opted in: the dialog's Cutter Finish Pass starts at 0, so a
// Cutter program is as quick as before the field existed.
test('cutter finish pass: the dialog starts with it off (0)', () => {
  const html = require('fs').readFileSync(require('path').join(__dirname, '..', 'config.html'), 'utf8');
  const tag = /<input[^>]*id="qc-cut-finish"[^>]*>/.exec(html);
  assert.ok(tag, 'Finish Pass field');
  assert.match(tag[0], /\bvalue="0"/);
});

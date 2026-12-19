// Corner Radius: one rounded corner of the stock, a rounded rectangle's
// corner arc alone: one arc per depth pass (an Arc Slot's center line,
// Finish Pass outside the radius) and a finishing arc at full depth. The
// programs are read back and the bit's path checked: the slot runs edge to
// edge so the corner comes off, the part is never touched, the last pass
// leaves the radius, every plunge is beside the stock, and the direction
// is right.
const test = require('node:test');
const assert = require('node:assert');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const CORNERS = ['front-left', 'front-right', 'back-left', 'back-right'];

function params(over) {
  return Object.assign({ radius: 20, bitDiameter: 6.35, finishAllowance: 0.3, corner: 'front-left',
    cutDirection: 'conventional', depth: 6, depthOfCut: 3, feedRate: 1500, plungeFeedRate: 400,
    spindleRpm: 18000 }, over);
}

// The moves of a program: { g, x, y, z, i, j } with modal X Y Z filled in.
function moves(gcode) {
  var out = [], x = 0, y = 0, z = 0, started = false;
  gcode.split('\n').forEach(function(line) {
    var t = line.replace(/\(.*?\)|;.*$/g, '').trim();
    var g = /^G([0-3])\b/.exec(t);
    if (!g || /G53/.test(t)) return;
    var w = {};
    t.replace(/([XYZIJ])(-?\d*\.?\d+)/g, function(_, k, v) { w[k] = +v; });
    var m = { g: +g[1], x0: x, y0: y, z0: z };
    if (w.X != null) x = w.X; if (w.Y != null) y = w.Y; if (w.Z != null) z = w.Z;
    m.x = x; m.y = y; m.z = z; m.i = w.I; m.j = w.J;
    if (w.X != null || w.Y != null) started = true;
    m.started = started;
    out.push(m);
  });
  return out;
}

// Points along the cutting moves at depth z (arcs sampled finely).
function pathAt(ms, z) {
  var pts = [];
  ms.forEach(function(m) {
    if (Math.abs(m.z - z) > 1e-6 || Math.abs(m.z0 - z) > 1e-6) return;
    if (m.g === 1) {
      for (var t = 0; t <= 1; t += 0.02) pts.push([m.x0 + (m.x - m.x0) * t, m.y0 + (m.y - m.y0) * t]);
    } else if (m.g === 2 || m.g === 3) {
      var cx = m.x0 + m.i, cy = m.y0 + m.j, r = Math.hypot(m.i, m.j);
      var a0 = Math.atan2(m.y0 - cy, m.x0 - cx), a1 = Math.atan2(m.y - cy, m.x - cx);
      var d = a1 - a0;
      if (m.g === 3 && d <= 0) d += 2 * Math.PI;
      if (m.g === 2 && d >= 0) d -= 2 * Math.PI;
      for (var k = 0; k <= 400; k++) { var a = a0 + d * k / 400; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
    }
  });
  return pts;
}

for (const imperial of [false, true]) {
  const k = imperial ? 1 / 25.4 : 1;
  const gen = makeQuickCutGenerator(imperial);
  for (const corner of CORNERS) for (const dir of ['conventional', 'climb', 'both'])
  for (const [radius, bit, fin] of [[20, 6.35, 0.3], [3, 6.35, 0.3], [50, 3.175, 0], [10, 12.7, 1]]) {
    test(`corner ${corner} ${dir} R${radius} bit ${bit} finish ${fin} ${imperial ? 'in' : 'mm'}`, function() {
      const p = params({ corner, cutDirection: dir, radius: radius * k, bitDiameter: bit * k, finishAllowance: fin * k,
        depth: 6 * k, depthOfCut: 2.5 * k });
      const g = gen.generateCornerProgram(p);
      const ms = moves(g);
      const R = radius * k, r = bit * k / 2, F = fin * k;
      const sx = /right/.test(corner) ? -1 : 1, sy = /back/.test(corner) ? -1 : 1;
      // In the +X +Y frame: the stock is u >= 0, v >= 0.
      const toUV = (pt) => [sx * pt[0], sy * pt[1]];
      const tol = imperial ? 1e-4 : 2e-3;
      const arcs = ms.filter((m) => m.g === 2 || m.g === 3);
      // One arc per depth pass, and the finishing arc.
      assert.strictEqual(arcs.length, 3 + (F > 0 ? 1 : 0));
      arcs.forEach(function(m, n) {
        assert.ok(Math.abs(m.x0 + m.i - sx * R) < tol && Math.abs(m.y0 + m.j - sy * R) < tol, 'arc center');
        const want = F > 0 && n === arcs.length - 1 ? R + r : R + r + F;
        assert.ok(Math.abs(Math.hypot(m.i, m.j) - want) < tol, `arc ${n} radius ${Math.hypot(m.i, m.j)} not ${want}`);
      });
      // Depth passes at 2.5, 5, 6; the finishing arc at full depth.
      assert.deepStrictEqual(arcs.map((m) => +(-m.z / k).toFixed(1)), [2.5, 5, 6].concat(F > 0 ? [6] : []));
      // Conventional is counterclockwise about the center (G3), climb G2.
      // Both Ways alternates the depth passes starting conventional; its
      // finishing pass is conventional.
      const gs = arcs.map((m) => m.g);
      if (dir === 'conventional') assert.ok(gs.every((a) => a === 3));
      if (dir === 'climb') assert.ok(gs.every((a) => a === 2));
      if (dir === 'both') gs.forEach((a, n) => assert.strictEqual(a, F > 0 && n === gs.length - 1 ? 3 : n % 2 ? 2 : 3));
      // Every plunge, and every rapid down below the stock top, is beside the
      // stock with the lead (2 mm) between the bit's edge and it.
      const lead = imperial ? 0.08 : 2;
      ms.filter((m) => (m.g === 1 || m.z < 0) && m.z < m.z0 - 1e-9).forEach(function(m) {
        const [u, v] = toUV([m.x, m.y]);
        assert.ok(u + r <= -lead + tol || v + r <= -lead + tol, `plunge at ${m.x}, ${m.y} too near the stock`);
      });
      // No straight feed below Z0 crosses the stock.
      ms.filter((m) => m.g === 1 && m.z < 0 && m.z0 < 0 && (m.x !== m.x0 || m.y !== m.y0)).forEach(function(m) {
        for (let t = 0; t <= 1; t += 0.05) {
          const [u, v] = toUV([m.x0 + (m.x - m.x0) * t, m.y0 + (m.y - m.y0) * t]);
          assert.ok(u + r <= tol || v + r <= tol, 'a straight feed below Z0 runs into the stock');
        }
      });
      const zs = [...new Set(arcs.map((m) => m.z))];
      zs.forEach(function(z) {
        const pts = pathAt(ms, z).map(toUV);
        const near = (u, v) => pts.reduce((best, q) => Math.min(best, Math.hypot(q[0] - u, q[1] - v)), Infinity);
        // The part (inside the radius) is never cut into.
        for (let a = 0; a <= 90; a += 3) {
          const t = a * Math.PI / 180, u = R - (R - tol * 4) * Math.cos(t), v = R - (R - tol * 4) * Math.sin(t);
          assert.ok(near(u, v) >= r - tol, 'the part is cut into');
        }
        // The slot runs from edge to edge just outside what's left: the
        // corner comes off. Points inside the stock at R + Finish + a little.
        const ring = R + F + Math.min(r, 0.05 * k);
        for (let a = 0; a <= 90; a += 1) {
          const t = a * Math.PI / 180, u = R - ring * Math.cos(t), v = R - ring * Math.sin(t);
          if (u < 0 || v < 0) continue;
          assert.ok(near(u, v) <= r + tol, `slot misses ${u.toFixed(3)}, ${v.toFixed(3)} at Z${z}`);
        }
      });
      // At full depth the edge is left on the radius.
      const full = pathAt(ms, arcs[arcs.length - 1].z).map(toUV);
      const min = full.reduce((m, q) => Math.min(m, Math.hypot(q[0] - R, q[1] - R)), Infinity);
      assert.ok(Math.abs(min - (R + r)) < tol * 2, 'last pass at R + bit radius');
      assert.ok(!/WARNING/.test(g));
    });
  }
}

test('corner radius refuses what it cannot cut', function() {
  const gen = makeQuickCutGenerator(false);
  [{ radius: 0 }, { bitDiameter: 0 }, { depth: 0 }, { depthOfCut: 0 }, { finishAllowance: 3.175 }].forEach(function(o) {
    const g = gen.generateCornerProgram(params(o));
    assert.match(g, /WARNING: invalid parameters/);
    assert.ok(!/G[23] /.test(g));
  });
});

// A pen or drag knife doesn't bend away from the line: no finish pass.
test('corner radius: no finish pass for a pen or drag knife', () => {
  const gen = makeQuickCutGenerator(false);
  for (const toolType of ['pen', 'drag-knife']) {
    const p = params({ toolType, bitDiameter: 0.5, finishAllowance: 0.3 });
    const g = gen.generateCornerProgram(p);
    assert.match(g, /Finish Pass: none, for a (pen|drag knife)/);
    const strip = (s) => s.split('\n').filter((l) => !/Finish Pass/.test(l)).join('\n');
    assert.equal(strip(g), strip(gen.generateCornerProgram(Object.assign({}, p, { finishAllowance: 0 }))));
    assert.doesNotMatch(g, /nothing to cut|WARNING/i);
  }
});

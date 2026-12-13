// Corner Radius: one rounded corner of the stock, a rounded rectangle's
// corner arc alone. The programs are read back and the bit's path checked:
// the waste between the arc and the corner is all cut, the kept part never
// touched, every plunge is beside the stock, and the direction is right.
const test = require('node:test');
const assert = require('node:assert');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const CORNERS = ['front-left', 'front-right', 'back-left', 'back-right'];

function params(over) {
  return Object.assign({ radius: 20, bitDiameter: 6.35, stepoverPct: 40, corner: 'front-left',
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
  for (const [radius, bit, stepover] of [[20, 6.35, 40], [3, 6.35, 40], [50, 3.175, 25], [10, 12.7, 90]]) {
    test(`corner ${corner} ${dir} R${radius} bit ${bit} ${stepover}% ${imperial ? 'in' : 'mm'}`, function() {
      const p = params({ corner, cutDirection: dir, radius: radius * k, bitDiameter: bit * k, stepoverPct: stepover,
        depth: 6 * k, depthOfCut: 3 * k });
      const g = gen.generateCornerProgram(p);
      const ms = moves(g);
      const R = radius * k, r = bit * k / 2;
      const sx = /right/.test(corner) ? -1 : 1, sy = /back/.test(corner) ? -1 : 1;
      // In the +X +Y frame: the stock is u >= 0, v >= 0.
      const toUV = (pt) => [sx * pt[0], sy * pt[1]];
      const tol = imperial ? 1e-4 : 2e-3;
      // Every arc is about the corner arc's center.
      ms.filter((m) => m.g === 2 || m.g === 3).forEach(function(m) {
        assert.ok(Math.abs(m.x0 + m.i - sx * R) < tol && Math.abs(m.y0 + m.j - sy * R) < tol, 'arc center');
      });
      // Arcs: conventional is counterclockwise about the center (G3), climb G2,
      // Both Ways alternates starting conventional.
      const arcs = ms.filter((m) => m.g === 2 || m.g === 3).map((m) => m.g);
      if (dir === 'conventional') assert.ok(arcs.every((a) => a === 3));
      if (dir === 'climb') assert.ok(arcs.every((a) => a === 2));
      if (dir === 'both') arcs.forEach((a, n) => assert.strictEqual(a, n % 2 ? 2 : 3));
      // Every plunge (Z going down at a feed) is beside the stock.
      ms.filter((m) => m.g === 1 && m.z < m.z0 - 1e-9).forEach(function(m) {
        const [u, v] = toUV([m.x, m.y]);
        assert.ok(u + r <= tol || v + r <= tol, `plunge at ${m.x}, ${m.y} touches the stock`);
      });
      // No move below Z0 crosses the stock unless it's an arc about the center.
      ms.filter((m) => m.g === 1 && m.z < 0 && m.z0 < 0 && (m.x !== m.x0 || m.y !== m.y0)).forEach(function(m) {
        for (let t = 0; t <= 1; t += 0.05) {
          const [u, v] = toUV([m.x0 + (m.x - m.x0) * t, m.y0 + (m.y - m.y0) * t]);
          assert.ok(u + r <= tol || v + r <= tol, 'a straight feed below Z0 runs into the stock');
        }
      });
      // At each depth: the waste is all cut, the part never touched.
      const zs = [...new Set(ms.filter((m) => m.g !== 0 && m.z < 0).map((m) => m.z))];
      assert.deepStrictEqual(zs.sort((a, b) => b - a).map((z) => +z.toFixed(3)), [-3 * k, -6 * k].map((z) => +z.toFixed(3)));
      zs.forEach(function(z) {
        const pts = pathAt(ms, z).map(toUV);
        const near = (u, v) => pts.reduce((best, q) => Math.min(best, Math.hypot(q[0] - u, q[1] - v)), Infinity);
        const step = R / 25;
        for (let u = step / 2; u < R; u += step) for (let v = step / 2; v < R; v += step) {
          const d = Math.hypot(u - R, v - R);
          if (d > R + step / 2) assert.ok(near(u, v) <= r + tol, `waste at ${u.toFixed(3)}, ${v.toFixed(3)} left`);
        }
        for (let a = 0; a <= 90; a += 3) {
          const t = a * Math.PI / 180, u = R - (R - tol * 4) * Math.cos(t), v = R - (R - tol * 4) * Math.sin(t);
          assert.ok(near(u, v) >= r - tol, 'the part is cut into');
        }
        // The last pass leaves the arc exactly: its edge reaches R from the center.
        const min = pts.reduce((m, q) => Math.min(m, Math.hypot(q[0] - R, q[1] - R)), Infinity);
        assert.ok(Math.abs(min - (R + r)) < tol * 2, 'last pass at R + bit radius');
      });
      assert.ok(!/WARNING/.test(g));
    });
  }
}

test('corner radius refuses what it cannot cut', function() {
  const gen = makeQuickCutGenerator(false);
  [{ radius: 0 }, { bitDiameter: 0 }, { depth: 0 }, { depthOfCut: 0 }].forEach(function(o) {
    const g = gen.generateCornerProgram(params(o));
    assert.match(g, /WARNING: invalid parameters/);
    assert.ok(!/G[23] /.test(g));
  });
});

test('corner radius passes: each takes at most a stepover', function() {
  const gen = makeQuickCutGenerator(false);
  const plan = gen.cornerRadiusPlan(params({ radius: 50, bitDiameter: 6, stepoverPct: 40 }));
  const step = 6 * 0.4, waste = 50 * Math.SQRT2 - 50;
  assert.strictEqual(plan.rings.length, Math.ceil(waste / step));
  // From the corner in: the first inner edge within a step of the corner.
  assert.ok(50 * Math.SQRT2 - (plan.rings[0] - 3) <= step + 1e-9);
  for (let n = 1; n < plan.rings.length; n++) assert.ok(plan.rings[n - 1] - plan.rings[n] <= step + 1e-9);
  assert.ok(Math.abs(plan.rings[plan.rings.length - 1] - 53) < 1e-9);
});

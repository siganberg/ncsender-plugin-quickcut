// Corner, Angled: the corner cut off straight from cutX along the X edge to
// cutY along the Y edge, its two new corners crisp or rounded. The programs
// are read back and the bit's sweep checked against the finished shape: the
// part is never touched, the last pass leaves the face (and the rounded
// corners) on the bit's edge, the slot runs edge to edge so the corner comes
// off, and every plunge is beside the stock, at shallow angles too.
const test = require('node:test');
const assert = require('node:assert');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const CORNERS = ['front-left', 'front-right', 'back-left', 'back-right'];
const most = (a, b) => (a + b + Math.hypot(a, b)) / 2;

function params(over) {
  return Object.assign({ style: 'angled', cutX: 20, cutY: 20, edgeRadius: 0, bitDiameter: 6.35, finishAllowance: 0.3,
    corner: 'front-left', cutDirection: 'conventional', depth: 6, depthOfCut: 2.5, feedRate: 1500,
    plungeFeedRate: 400, spindleRpm: 18000 }, over);
}

// The moves after the first X Y, each with its points (arcs sampled).
function moves(gcode) {
  const out = [];
  let x = 0, y = 0, z = 0;
  gcode.split('\n').forEach(function(line) {
    const t = line.replace(/\(.*?\)|;.*$/g, '').trim(), g = /^G([0-3])\b/.exec(t);
    if (!g || /G53/.test(t)) return;
    const w = {};
    t.replace(/([XYZIJ])(-?\d*\.?\d+)/g, (_, k, v) => { w[k] = +v; });
    const m = { g: +g[1], x0: x, y0: y, z0: z };
    if (w.X != null) x = w.X; if (w.Y != null) y = w.Y; if (w.Z != null) z = w.Z;
    Object.assign(m, { x, y, z, pts: [] });
    if (m.g < 2) for (let i = 0; i <= 40; i++) m.pts.push([m.x0 + (x - m.x0) * i / 40, m.y0 + (y - m.y0) * i / 40]);
    else {
      const cx = m.x0 + w.I, cy = m.y0 + w.J, r = Math.hypot(w.I, w.J);
      m.c = [cx, cy]; m.r = r;
      assert.ok(Math.abs(Math.hypot(x - cx, y - cy) - r) < 1e-4, 'arc ends on its radius');
      const a0 = Math.atan2(m.y0 - cy, m.x0 - cx);
      let d = Math.atan2(y - cy, x - cx) - a0;
      if (m.g === 3 && d <= 0) d += 2 * Math.PI;
      if (m.g === 2 && d >= 0) d -= 2 * Math.PI;
      assert.ok(Math.abs(d) < Math.PI / 2 + 1e-6, 'a corner arc is at most a quarter turn');
      for (let i = 0; i <= 40; i++) m.pts.push([cx + r * Math.cos(a0 + d * i / 40), cy + r * Math.sin(a0 + d * i / 40)]);
    }
    out.push(m);
  });
  return out.slice(out.findIndex((m) => m.x !== m.x0 || m.y !== m.y0));
}

// The finished edge, with the stock at +u +v: down the Y edge, along the face
// and out along the X edge, its corners rounded to e. Sampled points.
function edge(a, b, e) {
  const h = Math.hypot(a, b), by = b + e * (h - b) / a, ax = a + e * (h - a) / b, phi = Math.PI + Math.atan2(a, b);
  const pts = [], arc = (cx, cy, a0, a1) => { for (let i = 0; i <= 60; i++) { const t = a0 + (a1 - a0) * i / 60; pts.push([cx + e * Math.cos(t), cy + e * Math.sin(t)]); } };
  for (let i = 0; i <= 60; i++) pts.push([0, by + (60 - i) * b / 20]);
  arc(e, by, Math.PI, phi);
  const from = pts[pts.length - 1], n = pts.length;
  arc(ax, e, phi, 1.5 * Math.PI);
  const to = pts[n], line = [];
  for (let i = 1; i < 100; i++) line.push([from[0] + (to[0] - from[0]) * i / 100, from[1] + (to[1] - from[1]) * i / 100]);
  pts.splice(n, 0, ...line);
  for (let i = 0; i <= 60; i++) pts.push([ax + i * a / 20, 0]);
  return { pts, by, ax, inner: line.length ? line : pts };
}
// A point's distance to a move, exact: to its line, or to its arc (center
// c, radius r) when it's within the arc's sweep, else to its ends.
function segDist(p, m) {
  const e0 = m.pts[0], e1 = m.pts[m.pts.length - 1], d = (q) => Math.hypot(q[0] - p[0], q[1] - p[1]);
  if (m.c) {
    const mid = m.pts[m.pts.length / 2 | 0], u = [mid[0] - m.c[0], mid[1] - m.c[1]], v = [p[0] - m.c[0], p[1] - m.c[1]], w = [e0[0] - m.c[0], e0[1] - m.c[1]];
    const cos = (s, t) => (s[0] * t[0] + s[1] * t[1]) / (Math.hypot(...s) * Math.hypot(...t));
    if (Math.hypot(...v) > 0 && cos(u, v) >= cos(u, w)) return Math.abs(Math.hypot(...v) - m.r);
    return Math.min(d(e0), d(e1));
  }
  const dx = e1[0] - e0[0], dy = e1[1] - e0[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - e0[0]) * dx + (p[1] - e0[1]) * dy) / l2)) : 0;
  return d([e0[0] + t * dx, e0[1] + t * dy]);
}

for (const imperial of [false, true]) {
  const k = imperial ? 1 / 25.4 : 1, tol = imperial ? 4e-4 : 0.01, lead = imperial ? 0.08 : 2;
  const gen = makeQuickCutGenerator(imperial);
  for (const [a, b] of [[20, 20], [30, 12], [4, 40], [100, 3], [2, 1.5]])
  for (const er of [0, 1, 'most']) for (const [bit, fin] of [[6.35, 0.3], [3.175, 0], [12.7, 1]]) {
    test(`angled ${a} x ${b} corners R${er} bit ${bit} finish ${fin} ${imperial ? 'in' : 'mm'}`, function() {
      for (const corner of CORNERS) for (const cutDirection of ['conventional', 'climb', 'both']) {
        const A = a * k, B = b * k, E = er === 'most' ? most(A, B) : er * k, r = bit * k / 2, F = fin * k;
        const g = gen.generateCornerProgram(params({ corner, cutDirection, cutX: A, cutY: B, edgeRadius: E,
          bitDiameter: bit * k, finishAllowance: F, depth: 6 * k, depthOfCut: 2.5 * k }));
        assert.doesNotMatch(g, /WARNING|NaN|null|undefined/);
        g.split('\n').forEach((l) => assert.ok(l.length <= 79, l));
        const sx = /right/.test(corner) ? -1 : 1, sy = /back/.test(corner) ? -1 : 1;
        const ms = moves(g).map((m) => Object.assign(m, { pts: m.pts.map((p) => [sx * p[0], sy * p[1]]), c: m.c && [sx * m.c[0], sy * m.c[1]] }));
        const part = edge(A, B, E);
        const cuts = ms.filter((m) => m.g > 0 && m.z < 0 && m.z === m.z0);
        const depths = [...new Set(cuts.map((m) => +(-m.z / k).toFixed(1)))];
        assert.deepStrictEqual(depths, [2.5, 5, 6]);

        // Nothing at or below the stock top comes closer to the finished
        // edge than the bit's radius, nor runs over the part.
        ms.filter((m) => Math.min(m.z, m.z0) < 0).forEach(function(m) {
          part.pts.forEach((p) => assert.ok(segDist(p, m) >= r - tol, `${corner} ${cutDirection}: cuts into the part`));
          m.pts.forEach((q) => assert.ok(!(q[0] > E + r && q[1] > E + r && q[0] / A + q[1] / B > 1 + 1e-6 && q[0] > 0 && q[1] > 0), 'over the part'));
        });
        // Every way down is beside the stock with the lead to spare.
        ms.filter((m) => m.z < m.z0 && m.z < 0).forEach(function(m) {
          assert.ok(m.x === m.x0 && m.y === m.y0, 'plunges straight');
          assert.ok(sx * m.x + r <= -lead + tol || sy * m.y + r <= -lead + tol, `plunge at ${m.x}, ${m.y} is not beside the stock`);
        });
        // At each depth the bit reaches just outside the finished edge (the
        // Finish Pass's width on it), all the way from edge to edge: the
        // corner comes off.
        const passes = [];
        ms.forEach(function(m) {
          if (m.g > 0 && m.z < 0 && m.z === m.z0) { if (!passes.length || passes[passes.length - 1].z !== m.z) passes.push({ z: m.z, cuts: [] }); passes[passes.length - 1].cuts.push(m); }
        });
        passes.forEach(function(p) {
          part.inner.forEach(function(q) {
            const h = Math.hypot(A, B), out = [q[0] - (F + tol) * B / h, q[1] - (F + tol) * A / h];
            if (out[0] < 0 || out[1] < 0) return;
            assert.ok(Math.min(...p.cuts.map((m) => segDist(out, m))) <= r + tol, `Z${p.z}: slot misses ${out}`);
          });
        });
        // Above full depth, the Finish Pass's width is left on the edge.
        cuts.filter((m) => m.z !== passes[passes.length - 1].z).forEach((m) => part.pts.forEach((q) =>
          assert.ok(segDist(q, m) >= r + F - tol, 'a depth pass leaves too little for the finishing one')));
        // At full depth the last pass leaves the whole edge on the bit's edge.
        const full = cuts.filter((m) => m.z === passes[passes.length - 1].z);
        part.inner.forEach((q) => assert.ok(Math.abs(Math.min(...full.map((m) => segDist(q, m))) - r) < tol * 2, `edge not reached at ${q}`));
        // Rounded: the arcs too, tangent to the stock's edges.
        if (E > 0) part.pts.filter((q) => q[1] <= part.by + 1e-9 && q[0] <= part.ax + 1e-9)
          .forEach((q) => assert.ok(Math.abs(Math.min(...full.map((m) => segDist(q, m))) - r) < tol * 2, `rounded edge not reached at ${q}`));

        // Conventional keeps the part on the bit's left, climb on its right.
        // Both Ways alternates; its finishing pass is conventional.
        const face = cuts.filter((m) => E < most(A, B) * 0.999 && m.g === 1 && Math.abs((m.x - m.x0) * sx / A + (m.y - m.y0) * sy / B) < 1e-3 && Math.hypot(m.x - m.x0, m.y - m.y0) > 1e-3);
        face.forEach(function(m, n) {
          const left = (m.x - m.x0) * (sy * (B / 2 + B) - m.y0) - (m.y - m.y0) * (sx * (A / 2 + A) - m.x0) > 0;
          const want = cutDirection === 'climb' ? false : cutDirection === 'both' && !(F > 0 && n === face.length - 1) ? n % 2 === 0 : true;
          assert.strictEqual(left, want, `${corner} ${cutDirection} pass ${n}`);
        });
        if (E < most(A, B) * 0.999) assert.strictEqual(face.length, 3 + (F > 0 ? 1 : 0));
      }
    });
  }
}

test('angled corner: shallow angles do not run on far along the edge', function() {
  const gen = makeQuickCutGenerator(false);
  for (const [a, b] of [[100, 1.75], [1.75, 100]]) { // 1 and 89 degrees
    const xs = moves(gen.generateCornerProgram(params({ cutX: a, cutY: b })));
    const reach = Math.max(...xs.map((m) => Math.max(m.x - a, m.y - b)));
    assert.ok(reach <= 2 * 6.35 + 2, `runs ${reach} past the cut`);
  }
});

test('angled corner rounded as far as it goes is the plain rounded corner', function() {
  const gen = makeQuickCutGenerator(false), R = most(20, 20);
  const arcs = moves(gen.generateCornerProgram(params({ edgeRadius: R }))).filter((m) => m.g === 3);
  const round = moves(gen.generateCornerProgram(params({ style: 'radius', radius: R }))).filter((m) => m.g === 3);
  assert.strictEqual(round.length, 4);
  assert.strictEqual(arcs.length, 8); // two eighth turns for each quarter
  round.forEach(function(m, i) {
    assert.ok(Math.hypot(arcs[2 * i].x0 - m.x0, arcs[2 * i].y0 - m.y0) < 1e-3 && Math.hypot(arcs[2 * i + 1].x - m.x, arcs[2 * i + 1].y - m.y) < 1e-3);
  });
});

test('angled corner refuses what it cannot cut', function() {
  const gen = makeQuickCutGenerator(false);
  [{ cutX: 0 }, { cutY: 0 }, { cutY: -5 }, { edgeRadius: most(20, 20) + 0.1 }, { bitDiameter: 0 }, { depth: 0 }, { finishAllowance: 3.175 }].forEach(function(o) {
    const g = gen.generateCornerProgram(params(o));
    assert.match(g, /WARNING: invalid parameters/);
    assert.doesNotMatch(g, /^G[123] X/m);
  });
});

test('angled corner: the header names the cut', function() {
  const g = makeQuickCutGenerator(false).generateCornerProgram(params({ cutX: 20, cutY: 20 * Math.tan(Math.PI / 6), edgeRadius: 5 }));
  assert.match(g, /Angled Corner/);
  assert.match(g, /\(Cut off: 20mm along X, 11\.547mm along Y\)\n\(Cut Angle: 30 deg from the X edge\)/);
  assert.match(g, /Corner Radius: 5mm/);
});

test('the corner\'s distance to the finished edge counts the rounding', () => {
  const gen = makeQuickCutGenerator(false);
  for (const [a, b] of [[20, 20], [40, 10], [3, 100], [50, 10], [100, 3]]) for (const k of [0, 0.2, 0.6, 1]) {
    const e = k * most(a, b), reach = gen.cornerReach(gen.cornerRadiusPlan(params({ cutX: a, cutY: b, edgeRadius: e })));
    const real = Math.min(...edge(a, b, e).pts.map(([x, y]) => Math.hypot(x, y)));
    assert.ok(reach <= real + 1e-6 && real - reach < 0.05, `${a} x ${b} R ${e}: ${reach} vs ${real}`);
  }
  assert.ok(Math.abs(gen.cornerReach(gen.cornerRadiusPlan(params({ style: 'radius', radius: 10 }))) - 10 * (Math.SQRT2 - 1)) < 1e-9);
});

test('a cut outside 1 to 89 degrees is refused, one rounded to the limit is not', () => {
  for (const [a, b, ok] of [[48, 0.004, false], [100, 1, false], [1, 100, false], [3, 0.052, true], [100, 5728.996, true]]) {
    const g = makeQuickCutGenerator(false).generateCornerProgram(params({ cutX: a, cutY: b }));
    assert.equal(/WARNING: invalid/.test(g), !ok, `${a} x ${b}`);
  }
});

test('no move goes nowhere, and no arc ends where it starts', () => {
  for (const inch of [false, true]) for (const [a, b] of [[20, 20], [100, 1.75], [0.3, 0.0053], [0.004, 0.2]]) for (const k of [0.001, 0.5, 0.99999, 1]) {
    const g = makeQuickCutGenerator(inch).generateCornerProgram(params({ cutX: a, cutY: b, edgeRadius: k * most(a, b), bitDiameter: inch ? 0.02 : 0.5, finishAllowance: 0 }));
    let at = '';
    for (const line of g.split('\n')) {
      const m = /^G([0-3]) X(\S+) Y(\S+)/.exec(line);
      if (!m) continue;
      assert.notEqual(m[2] + ' ' + m[3], at, line);
      at = m[2] + ' ' + m[3];
    }
  }
});

test('every cutting move is at the Feed Rate, when a move that rounds to nothing is left out too', () => {
  // A 0.12 x 0.16 in cut with a 0.064 in bit: its first move in rounds onto the second.
  for (const [X, Y, bit] of [[30, 40, 1.6], [40, 30, 1.6], [3, 4, 1.6], [24, 10, 0.25]]) for (const corner of CORNERS) for (const cutDirection of ['conventional', 'climb']) {
    const g = makeQuickCutGenerator(true).generateCornerProgram(params({ cutX: X / 250, cutY: Y / 250, bitDiameter: bit / 25, finishAllowance: 0, depth: 0.02, depthOfCut: 0.02, feedRate: 60, plungeFeedRate: 10, corner, cutDirection }));
    let f = 0;
    g.split('\n').forEach((l) => {
      const m = /^G[123] [^;(]*F([\d.]+)/.exec(l);
      if (m) f = +m[1];
      if (/^G[123] X/.test(l)) assert.equal(f, 60, [X, Y, corner, cutDirection, l].join(' '));
    });
  }
});

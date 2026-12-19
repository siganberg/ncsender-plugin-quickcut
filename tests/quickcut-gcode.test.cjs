const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const GRBL_ARC_TOLERANCE_INCH = 0.00008;
const GRBL_ARC_TOLERANCE_MM = 0.002;

function baseParams(overrides) {
  return Object.assign({
    width: 50, height: 30,
    cornerRadius: 0,
    cutType: 'outer',
    origin: 'center',
    bitDiameter: 3.175,
    depth: 5, depthOfCut: 1,
    feedRate: 800, plungeFeedRate: 200,
    spindleRpm: 15000, spindleDelay: 1,
    mistM7: false, floodM8: false
  }, overrides || {});
}

function parseXY(line, prev) {
  const m = (re) => {
    const r = line.match(re);
    return r ? parseFloat(r[1]) : null;
  };
  const x = m(/(?<![A-Z])X(-?\d+\.?\d*)/i);
  const y = m(/(?<![A-Z])Y(-?\d+\.?\d*)/i);
  return { x: x !== null ? x : prev.x, y: y !== null ? y : prev.y };
}

function parseArc(line) {
  const m = (re) => {
    const r = line.match(re);
    return r ? parseFloat(r[1]) : null;
  };
  return {
    endX: m(/(?<![A-Z])X(-?\d+\.?\d*)/i),
    endY: m(/(?<![A-Z])Y(-?\d+\.?\d*)/i),
    i:    m(/(?<![A-Z])I(-?\d+\.?\d*)/i),
    j:    m(/(?<![A-Z])J(-?\d+\.?\d*)/i)
  };
}

function maxArcRadiusDelta(gcode) {
  const lines = gcode.split('\n');
  let pos = { x: 0, y: 0 };
  let worst = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('(')) continue;
    if (/^G0*[23]\b/i.test(line)) {
      const a = parseArc(line);
      if (a.endX === null || a.endY === null || a.i === null || a.j === null) continue;
      const cx = pos.x + a.i, cy = pos.y + a.j;
      const rS = Math.hypot(pos.x - cx, pos.y - cy);
      const rE = Math.hypot(a.endX - cx, a.endY - cy);
      const d = Math.abs(rS - rE);
      if (d > worst) worst = d;
      pos = { x: a.endX, y: a.endY };
    } else if (/^G0*[01]\b/i.test(line) || /^[XY]/i.test(line)) {
      pos = parseXY(line, pos);
    }
  }
  return worst;
}

// ---------- Rectangle: sharp corners ----------
//
// cornerRadius=0 → sharp part corners → sharp tool-path corners for
// either inner or outer cut mode. Outer cutting makes sharp outside
// corners by sharp-turning the tool center path around the part corner.
test('metric inner-cut rectangle with cornerRadius=0 has no arcs', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 50, height: 30, cornerRadius: 0, cutType: 'inner', bitDiameter: 3.175
  }));

  assert.match(gcode, /^G21 ; Metric units/m);
  assert.match(gcode, /^M3 S15000 ; Start spindle/m);
  assert.match(gcode, /^M30 ; Program end/m);
  assert.ok(!/\bG0*3\b/.test(gcode), 'inner sharp-corner path should have no arcs');
  const g1Count = gcode.split('\n').filter(l => /^G1\b/.test(l.trim())).length;
  assert.ok(g1Count > 5, `expected several G1 lines, got ${g1Count}`);
});

// ---------- Rectangle: rounded corners ----------
test('rounded-corner rectangle emits 4 G3 corner arcs per lap, radii consistent', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 50, height: 30, cornerRadius: 5, cutType: 'outer',
    depth: 2, depthOfCut: 1
    // Flat multi-pass: 2 depth-of-cut laps → 8 arcs (4 corners × 2 laps).
  }));

  const arcs = gcode.split('\n').filter(l => /^G3\b/.test(l.trim()));
  assert.equal(arcs.length, 8, `expected 4 arcs per lap x 2 laps = 8, got ${arcs.length}`);
  const worst = maxArcRadiusDelta(gcode);
  assert.ok(worst < GRBL_ARC_TOLERANCE_MM,
    `arc radius mismatch ${worst} exceeds grbl tolerance ${GRBL_ARC_TOLERANCE_MM}`);
});

test('outer cut with cornerRadius=0 emits sharp corners (no arcs)', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 50, height: 30, cornerRadius: 0, cutType: 'outer',
    bitDiameter: 3.175
  }));
  assert.ok(!/\bG0*3\b/.test(gcode),
    'outer cut with cornerRadius=0 must not emit arcs');
});

test('imperial rounded-corner arcs stay within grbl tolerance', () => {
  const gen = makeQuickCutGenerator(true).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 2, height: 1.5, cornerRadius: 0.25, cutType: 'outer',
    bitDiameter: 0.125, depth: 0.2, depthOfCut: 0.05,
    feedRate: 30, plungeFeedRate: 5
  }));
  const worst = maxArcRadiusDelta(gcode);
  assert.ok(worst < GRBL_ARC_TOLERANCE_INCH,
    `arc radius mismatch ${worst} in exceeds grbl tolerance ${GRBL_ARC_TOLERANCE_INCH}`);
});

// ---------- Cut type: inner vs outer offsets ----------
test('inner cut shrinks path by bitRadius; outer cut grows path by bitRadius', () => {
  const gen = makeQuickCutGenerator(false);
  const inner = gen.generateRectangleProgram(baseParams({
    width: 50, height: 30, cornerRadius: 0, cutType: 'inner',
    bitDiameter: 6
  }));
  // With bitDiameter=6: toolRadius=3.
  //   Inner path half-w = 25 - 3 = 22, half-h = 15 - 3 = 12
  //   Path corners: xR=22, yB=-12 → first G1 goes to (22, -12).
  assert.match(inner, /G1 X22\.000 Y-12\.000/);

  // Outer with cornerRadius=0: sharp part corners → sharp tool-path
  // corners. Half-w = 25 + 3 = 28, half-h = 15 + 3 = 18 → first G1 goes
  // to (28, -18). (Regression guard: earlier bug rounded the tool path
  // by toolRadius even when the user asked for sharp part corners.)
  const outer = gen.generateRectangleProgram(baseParams({
    width: 50, height: 30, cornerRadius: 0, cutType: 'outer',
    bitDiameter: 6
  }));
  assert.match(outer, /G1 X28\.000 Y-18\.000/);
  assert.ok(!/\bG0*3\b/.test(outer),
    'outer + cornerRadius=0 should emit sharp corners (no arcs)');
});

// ---------- Origin ----------
test('origin=center puts shape midpoint at (0,0)', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 20, origin: 'center', cornerRadius: 0, cutType: 'outer', bitDiameter: 0
  }));
  // First G0 goes to (0, -10) — mid-bottom of a 40x20 rect centered at 0
  assert.match(gcode, /G0 X0\.000 Y-10\.000/);
});

test('origin=back-left puts back-left of bounding box at (0,0)', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 20, origin: 'back-left', cornerRadius: 0, cutType: 'outer', bitDiameter: 0
  }));
  // Local center offset for top-left = (+w/2, -h/2) = (20, -10). Start = (cx, cy - h/2) = (20, -20).
  assert.match(gcode, /G0 X20\.000 Y-20\.000/);
});

test('origin=back-center puts back-center of bounding box at (0,0)', () => {
  // Center offset = (0, -h/2) = (0, -10). Start = (cx, cy - h/2) = (0, -20).
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 20, origin: 'back-center', cornerRadius: 0, cutType: 'outer', bitDiameter: 0
  }));
  assert.match(gcode, /G0 X0\.000 Y-20\.000/);
});

test('origin=front-center puts front-center of bounding box at (0,0)', () => {
  // Center offset = (0, +h/2) = (0, 10). Start = (cx, cy - h/2) = (0, 0).
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 20, origin: 'front-center', cornerRadius: 0, cutType: 'outer', bitDiameter: 0
  }));
  assert.match(gcode, /G0 X0\.000 Y0\.000/);
});

test('origin=left-center puts left-center of bounding box at (0,0)', () => {
  // Center offset = (+w/2, 0) = (20, 0). Start = (cx, cy - h/2) = (20, -10).
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 20, origin: 'left-center', cornerRadius: 0, cutType: 'outer', bitDiameter: 0
  }));
  assert.match(gcode, /G0 X20\.000 Y-10\.000/);
});

test('origin=right-center puts right-center of bounding box at (0,0)', () => {
  // Center offset = (-w/2, 0) = (-20, 0). Start = (cx, cy - h/2) = (-20, -10).
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 20, origin: 'right-center', cornerRadius: 0, cutType: 'outer', bitDiameter: 0
  }));
  assert.match(gcode, /G0 X-20\.000 Y-10\.000/);
});

// ---------- Depth passes ----------
test('depth passes: flat multi-pass, one ramp in + one lap per DOC step', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    depth: 6, depthOfCut: 2, cornerRadius: 0, cutType: 'inner', bitDiameter: 3.175
  }));
  const lines = gcode.split('\n');
  // 3 passes (depth 2/4/6), each a lap of 5 flat G1s (4 edges + back to the start).
  assert.equal(lines.filter(l => /^G1 X/.test(l) && !/ Z/.test(l)).length, 15);
  // Each pass starts from the floor above (the stock top first) at the plunge feed...
  const entries = lines.filter(l => /^G1 Z/.test(l));
  assert.deepEqual(entries, ['G1 Z0.000 F200', 'G1 Z-2.000 F200', 'G1 Z-4.000 F200']);
  // ...then ramps along the bottom edge and back to the start, down to the pass's depth.
  for (const [k, z] of [[0, '-2.000'], [1, '-4.000'], [2, '-6.000']]) {
    const i = lines.indexOf(entries[k]);
    assert.match(lines[i + 1], /^G1 X\S+ Y\S+ Z\S+ F800$/);
    assert.equal(lines[i + 2], 'G1 X0.000 Y-13.412 Z' + z);
  }
});

// ---------- Safe Z ----------
test('safeZHeightMm routes program start + end through G53', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({ safeZHeightMm: -5 }));
  assert.match(gcode, /G53 G0 Z-5\.000 ; Move to safe Z/);
  assert.match(gcode, /G53 G0 Z-5\.000 ; Return to safe Z/);
  assert.doesNotMatch(gcode, /G53 G0 Z0 /);
});

test('imperial + safeZHeightMm converts mm → inches', () => {
  const gen = makeQuickCutGenerator(true).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 2, height: 1.5, cornerRadius: 0, cutType: 'outer',
    bitDiameter: 0.125, depth: 0.2, depthOfCut: 0.05,
    feedRate: 30, plungeFeedRate: 5,
    safeZHeightMm: -5
  }));
  assert.match(gcode, /G53 G0 Z-0\.197 ; Move to safe Z/);
  assert.match(gcode, /G53 G0 Z-0\.197 ; Return to safe Z/);
});

test('safeZHeightMm=null falls back to G53 G0 Z0', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({ safeZHeightMm: null }));
  assert.match(gcode, /G53 G0 Z0 ; Move to machine Z0/);
  assert.match(gcode, /G53 G0 Z0 ; Return to machine Z0/);
});

// ---------- Rectangle: clearing (helical bore + expanding outward) ----------
//
// New clearing algorithm: helical bore at pocket center descends to depth,
// then concentric rectangles cut outward from innermost to outermost.
// Between levels the tool executes a G1 cut through material (outward
// motion always advances into fresh material). Helix radius = 0.6 ×
// toolRadius so the tool footprint sweeping around the helix path covers
// the pocket center — no leftover pillar.
test('clearing emits helical bore then expanding concentric rectangles', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 50, height: 30, cornerRadius: 0, cutType: 'clearing',
    bitDiameter: 6, depth: 2, depthOfCut: 1,
    stepoverPct: 40
    // bitDiameter=6, stepover=40% → step=2.4mm.
    // Outer path: halfW=22, halfH=12.
    // 5 concentric levels (same as before). 2 depth passes.
    // Helix radius = 0.6 × 3 = 1.8mm (center-clearing guarantee).
  }));

  assert.match(gcode, /^\(QuickCut: Rectangle \[clearing\]\)/m);
  assert.match(gcode, /^\(Entry: helical bore then expanding outward\)/m);
  assert.match(gcode, /^\(Stepover: 40%/m);

  // Rectangle laps: 5 G1 XY lines per sharp-corner lap × 5 levels × 2
  // passes = 50 G1 XY. Plus transitions (helix→innermost = 1 per pass;
  // between-level = 4 per pass) × 2 passes = 10 more G1 XY. Total = 60.
  const g1XY = gcode.split('\n').filter(l => /^G1 X\S+ Y\S+/.test(l.trim())).length;
  assert.equal(g1XY, 60, `expected 60 G1 XY lines (50 laps + 10 transitions), got ${g1XY}`);

  // Helical descent replaces plunge — no G1 Z-only lines.
  const g1Zonly = gcode.split('\n').filter(l => /^G1 Z-?\d/.test(l.trim())).length;
  assert.equal(g1Zonly, 0, `expected no G1 Z plunge (helix takes over), got ${g1Zonly}`);

  // At least one helical G3 with Z per depth pass. Pass 1 descends
  // from +2 to -1 (3mm ≤ maxPitch 1.5 → 2 turns). Pass 2 descends from
  // -1 to -2 (1mm ≤ 1.5 → 1 turn). Each turn = 2 semicircles (visualizer
  // compatibility), so 2×(2+1) = 6 helical arcs.
  const helices = gcode.split('\n').filter(l => /^G3\b.*\bZ-?\d/.test(l.trim()));
  assert.equal(helices.length, 6, `expected 6 helical G3 arcs (2 semicircles x (2 turns pass1 + 1 turn pass2)), got ${helices.length}`);
});

test('helix radius stays under toolRadius so center gets cleared', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 50, height: 30, cornerRadius: 0, cutType: 'clearing',
    bitDiameter: 6, depth: 1, depthOfCut: 1, stepoverPct: 40
  }));
  // Helix G3 lines carry I<-helixRadius> J0. Parse I to get helixRadius
  // and verify it's below toolRadius (3) — if it weren't, a pillar of
  // uncut material would remain at the pocket center.
  const helixLine = gcode.split('\n').map(l => l.trim())
    .find(l => /^G3\b.*\bZ-?\d/.test(l));
  assert.ok(helixLine, 'expected a helical G3 line');
  const iMatch = helixLine.match(/(?<![A-Z])I(-?\d+\.?\d*)/i);
  assert.ok(iMatch, `helix line missing I offset: ${helixLine}`);
  const helixRadius = Math.abs(parseFloat(iMatch[1]));
  const toolRadius = 3;
  assert.ok(helixRadius < toolRadius,
    `helix radius ${helixRadius} must be < toolRadius ${toolRadius} to clear center`);
  assert.ok(helixRadius > toolRadius * 0.1,
    `helix radius ${helixRadius} too small — should fall back to plunge instead`);
});

test('clearing transitions between levels are G1 cuts, not G0 rapids', () => {
  // In expanding-outward, every level advances into uncut material — so
  // level-to-level moves must be G1 (cutting), never G0. A G0 would send
  // the tool into fresh material at max feed and break the bit.
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 40, cornerRadius: 0, cutType: 'clearing',
    bitDiameter: 6, depth: 1, depthOfCut: 1, stepoverPct: 50
  }));
  const lines = gcode.split('\n').map(l => l.trim());
  // Any G0 XY line at cutting depth (post-helix, pre-final-lift) must be
  // ONLY the between-pass return-to-helix-start (there's just one pass
  // here, so zero). Verify no G0 XY appears between the first G3 helix
  // and the final G0 Z lift.
  const g3Idx = lines.findIndex(l => /^G3\b.*\bZ-?\d/.test(l));
  const finalLiftIdx = lines.length - 1
    - [...lines].reverse().findIndex(l => /^G0 Z/.test(l));
  assert.ok(g3Idx >= 0 && finalLiftIdx > g3Idx, 'expected helix then final Z lift');
  const between = lines.slice(g3Idx + 1, finalLiftIdx);
  const g0XY = between.filter(l => /^G0 X\S+ Y\S+/.test(l));
  assert.equal(g0XY.length, 0,
    `single-pass clearing should have zero G0 XY between helix and final lift, got ${g0XY.length}: ${g0XY.join(' | ')}`);
});

test('clearing multi-pass rapids back to helix start between passes only', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 40, cornerRadius: 0, cutType: 'clearing',
    bitDiameter: 6, depth: 3, depthOfCut: 1, stepoverPct: 50
    // 3 depth passes. Between passes: 2 return-to-helix-start rapids.
  }));
  const lines = gcode.split('\n').map(l => l.trim());
  const g3Idx = lines.findIndex(l => /^G3\b.*\bZ-?\d/.test(l));
  const finalLiftIdx = lines.length - 1
    - [...lines].reverse().findIndex(l => /^G0 Z/.test(l));
  const between = lines.slice(g3Idx + 1, finalLiftIdx);
  const g0XY = between.filter(l => /^G0 X\S+ Y\S+/.test(l));
  assert.equal(g0XY.length, 2,
    `3-pass clearing expects 2 return-to-helix-start G0 XY rapids, got ${g0XY.length}`);
});

test('clearing on shape smaller than tool warns and skips', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 5, height: 5, cornerRadius: 0, cutType: 'clearing',
    bitDiameter: 6
  }));
  assert.match(gcode, /WARNING: shape smaller than tool diameter/);
  assert.ok(!/\bG1 X.*Y/.test(gcode), 'should emit no cutting moves');
});

test('clearing preserves cornerRadius only on outermost level', () => {
  // Interior levels are roughing — sharp corners are fine and simpler.
  // Only the final outermost pass carries the finished part's radius.
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 40, height: 40, cornerRadius: 8, cutType: 'clearing',
    bitDiameter: 6, depth: 1, depthOfCut: 1, stepoverPct: 50
    // Single depth pass. Descent = 3mm (from slowPlungeStart Z=+2 to Z=-1),
    // maxPitch = 1.5 → 2 helix turns. Plus 4 corner arcs on outermost.
    // Total G3 = 6.
  }));
  // Corner arcs on outermost: G3 without Z (constant Z during a lap).
  const cornerArcs = gcode.split('\n').filter(l => {
    const t = l.trim();
    return /^G3\b/.test(t) && !/\bZ-?\d/.test(t);
  });
  assert.equal(cornerArcs.length, 4,
    `expected 4 corner arcs on outermost lap (interior levels sharp), got ${cornerArcs.length}`);
  // Helix arcs: G3 with Z. 2 turns × 2 semicircles per turn = 4.
  const helices = gcode.split('\n').filter(l => /^G3\b.*\bZ-?\d/.test(l.trim()));
  assert.equal(helices.length, 4,
    `expected 4 helical semicircle arcs (2 turns × 2 halves), got ${helices.length}`);
  const worst = maxArcRadiusDelta(gcode);
  assert.ok(worst < GRBL_ARC_TOLERANCE_MM,
    `clearing arc radii should stay within grbl tolerance, got ${worst}`);
});

// ---------- Pattern (grid + circular) ----------
//
// Pattern replicates the same shape at multiple positions inside a
// single program. Header/spindle/coolant run once; each instance emits
// its own approach, plunge, cut, and safe-Z lift.
test('honeycomb: yCount is every row; rows alternate primary and shifted', () => {
  // 3 across, 5 rows 20mm apart (primary rows 40mm apart):
  //   Row 0 primary (y=0):    x = 0, 40, 80          → 3 items
  //   Shifted    (y=20):      x = 20, 60, 100        → 3 items
  //   Row 1 primary (y=40):   x = 0, 40, 80          → 3 items
  //   Shifted    (y=60):      x = 20, 60, 100        → 3 items
  //   Row 2 primary (y=80):   x = 0, 40, 80          → 3 items
  //   Total = 15.
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 5, cutType: 'inner', bitDiameter: 3,
    pattern: { enabled: true, style: 'honeycomb', xDist: 40, yDist: 20, xCount: 3, yCount: 5 }
  }));
  assert.match(gcode, /^\(QuickCut: Circle x 15\)/m);
  // The header counts columns, as the dialog's X Count does: 3 full + 3 shifted.
  assert.match(gcode, /^\(Pattern: Honeycomb 6x5/m);
  // Origin=center anchors the WHOLE pattern's aggregate bbox center at
  // (0,0), so instance coordinates are shifted by (-50, -40) — the
  // negative of the aggregate bbox center for this 100×80 spread.
  assert.match(gcode, /\(Instance 1\/15 at X-50\.000 Y-40\.000\)/);
  assert.match(gcode, /\(Instance 3\/15 at X30\.000 Y-40\.000\)/);
  assert.match(gcode, /\(Instance 4\/15 at X-30\.000 Y-20\.000\)/);
  assert.match(gcode, /\(Instance 6\/15 at X50\.000 Y-20\.000\)/);
  assert.match(gcode, /\(Instance 7\/15 at X-50\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 13\/15 at X-50\.000 Y40\.000\)/);
});

test('honeycomb: an even row count ends on a shifted row', () => {
  const g = makeQuickCutGenerator(false);
  const pts = g.computePatternPositions({ enabled: true, style: 'honeycomb', xDist: 40, yDist: 20, xCount: 3, yCount: 4 });
  assert.equal(pts.length, 12);
  assert.deepEqual([...new Set(pts.map(q => q.y))], [0, 20, 40, 60]);
  assert.deepEqual(pts.filter(q => q.y === 60).map(q => q.x), [20, 60, 100]);
  // One row is just the primary one.
  assert.deepEqual(g.computePatternPositions({ enabled: true, style: 'honeycomb', xDist: 40, yDist: 40, xCount: 3, yCount: 1 }).map(q => q.y), [0, 0, 0]);
});

test('honeycomb + Symmetric Ends: shifted rows have one less item; ends are always primary', () => {
  // 3 across, 5 rows, with hexTrim:
  //   Primary row 0 (y=0):  3 items
  //   Shifted    (y=20):    2 items (trim)
  //   Primary row 1 (y=40): 3 items
  //   Shifted    (y=60):    2 items (trim)
  //   Primary row 2 (y=80): 3 items
  //   Total = 3+2+3+2+3 = 13.
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 5, cutType: 'inner', bitDiameter: 3,
    pattern: {
      enabled: true, style: 'honeycomb', hexTrim: true,
      xDist: 40, yDist: 20, xCount: 3, yCount: 5
    }
  }));
  assert.match(gcode, /^\(QuickCut: Circle x 13\)/m);
  // Aggregate bbox is 80×80 (Symmetric Ends trims to 80 wide); center
  // shift = (-40, -40).
  assert.match(gcode, /\(Instance 1\/13 at X-40\.000 Y-40\.000\)/);
  assert.match(gcode, /\(Instance 3\/13 at X40\.000 Y-40\.000\)/);
  assert.match(gcode, /\(Instance 4\/13 at X-20\.000 Y-20\.000\)/);
  assert.match(gcode, /\(Instance 5\/13 at X20\.000 Y-20\.000\)/);
  assert.match(gcode, /\(Instance 6\/13 at X-40\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 13\/13 at X40\.000 Y40\.000\)/);
});

test('linear 2×2 pattern emits 4 instances at correct offsets', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 20, height: 20, cornerRadius: 0, cutType: 'inner',
    bitDiameter: 3, depth: 1, depthOfCut: 1,
    origin: 'center',
    pattern: { enabled: true, style: 'linear', xDist: 50, yDist: 40, xCount: 2, yCount: 2 }
  }));
  // Header mentions pattern count + description
  assert.match(gcode, /^\(QuickCut: Rectangle x 4\)/m);
  assert.match(gcode, /^\(Pattern: Linear 2x2 \[dX=50, dY=40\]\)/m);
  // origin=center anchors the pattern's aggregate bbox (2×2 rects with
  // dX=50 dY=40, W=H=20) center at (0,0). Center shift = (-25, -20).
  assert.match(gcode, /\(Instance 1\/4 at X-25\.000 Y-20\.000\)/);
  assert.match(gcode, /\(Instance 2\/4 at X25\.000 Y-20\.000\)/);
  assert.match(gcode, /\(Instance 3\/4 at X-25\.000 Y20\.000\)/);
  assert.match(gcode, /\(Instance 4\/4 at X25\.000 Y20\.000\)/);
  // One M3 spindle-start line, not four.
  const spindleStarts = gcode.split('\n').filter(l => /^M3\b/.test(l.trim())).length;
  assert.equal(spindleStarts, 1, 'spindle should start once for the whole program');
  const spindleStops = gcode.split('\n').filter(l => /^M5\b/.test(l.trim())).length;
  assert.equal(spindleStops, 1, 'spindle should stop once at program end');
});

test('linear pattern with negative distance reverses direction', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 10, height: 10, cornerRadius: 0, cutType: 'inner',
    bitDiameter: 3, depth: 1, depthOfCut: 1, origin: 'center',
    pattern: { enabled: true, style: 'linear', xDist: -30, yDist: 20, xCount: 3, yCount: 1 }
  }));
  // Raw positions (0,0),(-30,0),(-60,0). Aggregate bbox center = (-30,0);
  // origin=center shifts by (+30, 0).
  assert.match(gcode, /\(Instance 1\/3 at X30\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 2\/3 at X0\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 3\/3 at X-30\.000 Y0\.000\)/);
});

test('circular (follow) pattern: instances rotate to match their position angle', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 20, height: 10, cornerRadius: 0, cutType: 'outer',
    origin: 'center', bitDiameter: 0, depth: 1, depthOfCut: 1,
    pattern: { enabled: true, style: 'circular-follow', count: 4, radius: 40, startAngle: 0 }
  }));
  assert.match(gcode, /\(Instance 1\/4 at X40\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 2\/4 at X0\.000 Y40\.000 rot=90\.000 deg\)/);
  assert.match(gcode, /Pattern: Circular \[Path Direction\] n=4 r=40 start=0 deg/);
});

test('circular pattern (no follow) leaves instances un-rotated', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 20, height: 10, cornerRadius: 0, cutType: 'outer',
    origin: 'center', bitDiameter: 0, depth: 1, depthOfCut: 1,
    pattern: { enabled: true, style: 'circular', count: 4, radius: 40, startAngle: 0 }
  }));
  // Instance comment should NOT include a rot=... suffix.
  assert.ok(!/Instance 2\/4[^)]*rot=/.test(gcode),
    'plain Circular must not rotate instances');
});

test('circular pattern places instances on the polar circle', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 6, height: 6, cornerRadius: 0, cutType: 'inner',
    bitDiameter: 2, depth: 1, depthOfCut: 1, origin: 'center',
    pattern: { enabled: true, style: 'circular', count: 4, radius: 40, startAngle: 0 }
  }));
  // 4 instances at 0°, 90°, 180°, 270° with radius 40.
  assert.match(gcode, /\(Instance 1\/4 at X40\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 2\/4 at X0\.000 Y40\.000\)/);
  assert.match(gcode, /\(Instance 3\/4 at X-40\.000 Y0\.000\)/);
  assert.match(gcode, /\(Instance 4\/4 at X-?0\.000 Y-40\.000\)/);
});

test('pattern disabled → single instance (no pattern header, no instance comments)', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    pattern: { enabled: false, style: 'linear', xDist: 50, yDist: 50, xCount: 3, yCount: 3 }
  }));
  assert.ok(!/Pattern:/.test(gcode), 'no Pattern: header comment when disabled');
  assert.ok(!/Instance \d/.test(gcode), 'no instance comments when disabled');
});

test('pattern applies to clearing too — one helix per instance', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 30, height: 30, cornerRadius: 0, cutType: 'clearing',
    bitDiameter: 6, depth: 1, depthOfCut: 1, stepoverPct: 40,
    pattern: { enabled: true, style: 'linear', xDist: 60, yDist: 0, xCount: 2, yCount: 1 }
  }));
  // 2 instances × (descent 3mm / maxPitch 1.5 = 2 turns) × 2 semicircles = 8 helical arcs.
  const helices = gcode.split('\n').filter(l => /^G3\b.*\bZ-?\d/.test(l.trim())).length;
  assert.equal(helices, 8, `expected 8 helical semicircles (2 instances x 2 turns x 2 halves), got ${helices}`);
  // 2 instance comments.
  const instanceLines = gcode.split('\n').filter(l => /\(Instance \d+\/\d+/.test(l.trim())).length;
  assert.equal(instanceLines, 2, `expected 2 instance comments, got ${instanceLines}`);
});

// ---------- Pattern angle ----------
//
// Linear/Honeycomb accept an angle: xDist becomes the center-to-center
// step ALONG the angled row and yDist the step across it.
function instanceCenters(gcode) {
  return [...gcode.matchAll(/\(Instance \d+\/\d+ at X(-?[\d.]+) Y(-?[\d.]+)/g)]
    .map(m => ({ x: parseFloat(m[1]), y: parseFloat(m[2]) }));
}

test('pattern angle 0 is identical to no angle', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const pattern = { enabled: true, style: 'linear', xDist: 50, yDist: 40, xCount: 2, yCount: 2 };
  const plain = gen(baseParams({ origin: 'back-left', pattern }));
  const zero = gen(baseParams({ origin: 'back-left', pattern: Object.assign({ angle: 0, rotateShapes: true }, pattern) }));
  assert.equal(zero, plain);
});

test('linear pattern at 36° puts centers on a 36° line, xDist apart', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 10,
    pattern: { enabled: true, style: 'linear', xDist: 40, yDist: 0, xCount: 3, yCount: 1, angle: 36 }
  }));
  assert.match(gcode, /^\(Pattern: Linear 3x1 \[dX=40, dY=0\] angle=36 deg\)/m);
  const c = instanceCenters(gcode);
  assert.equal(c.length, 3);
  for (let i = 1; i < c.length; i++) {
    const dx = c[i].x - c[i - 1].x, dy = c[i].y - c[i - 1].y;
    assert.ok(Math.abs(Math.hypot(dx, dy) - 40) < 0.002, `step ${i} length ${Math.hypot(dx, dy)}`);
    assert.ok(Math.abs(Math.atan2(dy, dx) * 180 / Math.PI - 36) < 0.01, `step ${i} angle`);
  }
  // origin=center: middle instance lands on (0, 0).
  assert.ok(Math.abs(c[1].x) < 0.001 && Math.abs(c[1].y) < 0.001);
});

test('linear pattern at 90° matches the old Y-column layout', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const angled = gen(circleBase({
    diameter: 10, origin: 'front-left',
    pattern: { enabled: true, style: 'linear', xDist: 30, yDist: 0, xCount: 3, yCount: 1, angle: 90 }
  }));
  const column = gen(circleBase({
    diameter: 10, origin: 'front-left',
    pattern: { enabled: true, style: 'linear', xDist: 0, yDist: 30, xCount: 1, yCount: 3 }
  }));
  assert.deepEqual(
    instanceCenters(angled).map(p => [p.x, p.y]),
    instanceCenters(column).map(p => [Math.abs(p.x), p.y])
  );
});

test('honeycomb at an angle rotates the shifted rows too', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 5, bitDiameter: 3,
    pattern: { enabled: true, style: 'honeycomb', xDist: 40, yDist: 20, xCount: 2, yCount: 3, angle: 90 }
  }));
  // Local (0,0),(40,0) | shifted (20,20),(60,20) | (0,40),(40,40),
  // rotated 90° → x = -v, y = u. Shifted item 3 sits 20 left of row 0.
  const c = instanceCenters(gcode);
  assert.equal(c.length, 6);
  assert.ok(Math.abs((c[2].x - c[0].x) - (-20)) < 0.001);
  assert.ok(Math.abs((c[2].y - c[0].y) - 20) < 0.001);
});

test('rotateShapes turns each rectangle with the row; arcs stay in tolerance', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const params = {
    width: 20, height: 10, cornerRadius: 3, cutType: 'outer', bitDiameter: 3,
    depth: 1, depthOfCut: 1, origin: 'back-left'
  };
  const rotated = gen(baseParams(Object.assign({}, params, {
    pattern: { enabled: true, style: 'linear', xDist: 40, yDist: 0, xCount: 3, yCount: 1, angle: 36, rotateShapes: true }
  })));
  assert.match(rotated, /angle=36 deg rotated/);
  assert.match(rotated, /\(Instance 2\/3 at X\S+ Y\S+ rot=36\.000 deg\)/);
  assert.ok(maxArcRadiusDelta(rotated) < GRBL_ARC_TOLERANCE_MM);

  const plain = gen(baseParams(Object.assign({}, params, {
    pattern: { enabled: true, style: 'linear', xDist: 40, yDist: 0, xCount: 3, yCount: 1, angle: 36 }
  })));
  assert.ok(!/rot=/.test(plain), 'rotateShapes off must not rotate instances');
});

test('rotated instances anchor origin on their rotated extents', () => {
  // A single 20×10 rect rotated 90° is 10 wide × 20 tall, so with
  // origin=front-left its center sits at (5, 10), not (10, 5).
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 20, height: 10, cutType: 'outer', bitDiameter: 0, depth: 1, depthOfCut: 1,
    origin: 'front-left',
    pattern: { enabled: true, style: 'linear', xDist: 40, yDist: 0, xCount: 2, yCount: 1, angle: 90, rotateShapes: true }
  }));
  assert.match(gcode, /\(Instance 1\/2 at X5\.000 Y10\.000 rot=90\.000 deg\)/);
  assert.match(gcode, /\(Instance 2\/2 at X5\.000 Y50\.000 rot=90\.000 deg\)/);
});

// ---------- Circle ----------
//
// Circle perimeter: helical descent (semicircles per revolution) + final
// cleanup circle at target depth. Circle clearing: helical bore at
// center + expanding concentric rings.
function circleBase(overrides) {
  return Object.assign({
    diameter: 30,
    cutType: 'inner',
    origin: 'center',
    bitDiameter: 3, depth: 2, depthOfCut: 1,
    feedRate: 800, plungeFeedRate: 200,
    spindleRpm: 15000, spindleDelay: 1,
    mistM7: false, floodM8: false
  }, overrides || {});
}

test('circle perimeter emits helical descent + final cleanup circle', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 30, cutType: 'inner', bitDiameter: 3, depth: 2, depthOfCut: 1
  }));
  assert.match(gcode, /^\(QuickCut: Circle\)/m);
  // 2 depth passes × 2 semicircles per revolution = 4 descending arcs.
  // Plus 2 final cleanup semicircles = 6 total G3 arcs.
  const arcs = gcode.split('\n').filter(l => /^G3\b/.test(l.trim())).length;
  assert.equal(arcs, 6, `expected 6 G3 arcs (2 passes x 2 halves + 2 cleanup halves), got ${arcs}`);
  // Cleanup arcs have no Z coordinate.
  const cleanup = gcode.split('\n').filter(l => {
    const t = l.trim();
    return /^G3\b/.test(t) && !/\bZ-?\d/.test(t);
  }).length;
  assert.equal(cleanup, 2, `expected 2 cleanup semicircles, got ${cleanup}`);
});

test('circle inner cut shrinks path by bitRadius; outer grows it', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  // Inner: path radius = 30/2 - 3/2 = 13.5 → starts at (13.5, 0).
  const inner = gen(circleBase({ diameter: 30, cutType: 'inner', bitDiameter: 3 }));
  assert.match(inner, /G0 X13\.500 Y0\.000/);
  // Outer: path radius = 30/2 + 3/2 = 16.5 → starts at (16.5, 0).
  const outer = gen(circleBase({ diameter: 30, cutType: 'outer', bitDiameter: 3 }));
  assert.match(outer, /G0 X16\.500 Y0\.000/);
});

test('circle too small for tool warns and skips', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({ diameter: 2, cutType: 'inner', bitDiameter: 6 }));
  assert.match(gcode, /WARNING: circle smaller than tool diameter/);
  assert.ok(!/\bG3\b/.test(gcode), 'no arcs when nothing to cut');
});

test('circle arcs stay within grbl arc tolerance', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 40, cutType: 'outer', bitDiameter: 6, depth: 3, depthOfCut: 1
  }));
  const worst = maxArcRadiusDelta(gcode);
  assert.ok(worst < GRBL_ARC_TOLERANCE_MM,
    `circle arc radii should stay within grbl tolerance, got ${worst}`);
});

test('circle clearing emits helical bore + expanding concentric rings', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 50, cutType: 'clearing',
    bitDiameter: 6, depth: 1, depthOfCut: 1, stepoverPct: 40
  }));
  assert.match(gcode, /^\(QuickCut: Circle \[clearing\]\)/m);
  assert.match(gcode, /^\(Entry: helical bore then expanding outward\)/m);
  // Single depth pass — descent 3mm ÷ 1.5mm/turn = 2 turns → 4 helix arcs.
  const helices = gcode.split('\n').filter(l => /^G3\b.*\bZ-?\d/.test(l.trim())).length;
  assert.equal(helices, 4, `expected 4 helical semicircles, got ${helices}`);
  // Constant-Z ring arcs — pathRadius=22, step=2.4 → radii=[22,19.6,17.2,
  // 14.8,12.4,10.0,7.6,5.2,2.8] (stop when r<=toolRadius=3, so 2.8 pushed
  // then break). 9 rings × 2 semis = 18 constant-Z G3 arcs.
  const ringArcs = gcode.split('\n').filter(l => {
    const t = l.trim();
    return /^G3\b/.test(t) && !/\bZ-?\d/.test(t);
  }).length;
  assert.equal(ringArcs, 18, `expected 18 constant-Z ring semicircles (9 rings x 2 halves), got ${ringArcs}`);
});

test('circle pattern replicates the whole ring at each position', () => {
  const gen = makeQuickCutGenerator(false).generateCircleProgram;
  const gcode = gen(circleBase({
    diameter: 20, cutType: 'inner', bitDiameter: 3,
    pattern: { enabled: true, style: 'circular', count: 3, radius: 30, startAngle: 0 }
  }));
  assert.match(gcode, /^\(QuickCut: Circle x 3\)/m);
  // Circular ring positions (30,0), (-15, 25.98), (-15, -25.98) with
  // D=20 circles. Aggregate bbox center = (7.5, 0); origin=center shifts
  // by (-7.5, 0). First instance = (22.5, 0).
  assert.match(gcode, /\(Instance 1\/3 at X22\.500 Y-?0\.000\)/);
  const spindleStarts = gcode.split('\n').filter(l => /^M3\b/.test(l.trim())).length;
  assert.equal(spindleStarts, 1, 'spindle starts once for the whole program');
});

// ---------- Planer ----------
function planerBase(overrides) {
  return Object.assign({
    width: 100, height: 80, overrun: 2, origin: 'front-left',
    pattern: 'zigzagY', stepoverPct: 40,
    depth: 2, depthOfCut: 1,
    bitDiameter: 6, feedRate: 1500, plungeFeedRate: 300,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
  }, overrides || {});
}

test('planer zigzagY makes long strokes along Y with stepover in X', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({
    width: 100, height: 80, overrun: 0, pattern: 'zigzagY',
    bitDiameter: 6, stepoverPct: 50, depth: 1, depthOfCut: 1
  }));
  assert.match(gcode, /^\(QuickCut: Planer\)/m);
  assert.match(gcode, /^\(Pattern: zigzagY\)/m);
  // Long strokes end a radius past Y=80 or Y=0 (start bottom-left = (0,0)),
  // so the bit's edge clears the stock. Both ends from the zigzag.
  assert.match(gcode, /^G[123] .*Y83\.000/m);
  assert.match(gcode, /^G[123] .*Y-3\.000/m);
});

test('planer zigzagX makes long strokes along X with stepover in Y', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({
    width: 60, height: 40, overrun: 0, pattern: 'zigzagX',
    bitDiameter: 6, stepoverPct: 50, depth: 1, depthOfCut: 1
  }));
  assert.match(gcode, /G1 X63\.000/);
  assert.match(gcode, /G1 X-3\.000/);
});

test('planer overrun extends the cut area past every edge', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({
    width: 40, height: 30, overrun: 5, origin: 'front-left',
    pattern: 'zigzagY', depth: 1, depthOfCut: 1
  }));
  // Along the passes (Y) Overrun is from the 6 mm bit's edge: 5 + 3 out.
  // Across them (X) the first pass hangs 5 over the edge (more than the
  // bit's 60% not stepped over, 3.6): its center 2 out.
  assert.match(gcode, /G0 X-2\.000 Y-8\.000/);
  assert.match(gcode, /^\(First and last pass: the bit hangs 5mm past the stock\)$/m);
  // Cut extends to -8 + (30 + 8*2) = 38 in Y — top of extended region.
  assert.match(gcode, /^G[123] .*Y38\.000/m);
});

test('planer spiral pattern spirals outside-in', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({
    width: 20, height: 20, overrun: 0, pattern: 'spiral',
    bitDiameter: 6, stepoverPct: 50, depth: 1, depthOfCut: 1
  }));
  // First spiral move goes to bottom-right corner.
  assert.match(gcode, /G1 X20\.000 Y0\.000/);
});

test('planer multi-depth emits one plunge per pass', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({ depth: 3, depthOfCut: 1 }));
  const plunges = gcode.split('\n').filter(l => /^G1 Z-\d/.test(l.trim())).length;
  assert.equal(plunges, 3, `expected 3 depth plunges, got ${plunges}`);
});

test('planer thickness mode emits POSITIVE Z above wasteboard', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({
    mode: 'thickness', startingThickness: 20, depth: 3, depthOfCut: 1
  }));
  assert.match(gcode, /^\(Mode: Target Thickness\)/m);
  // 3 passes at Z=19, 18, 17 (thicknessStartZ - depth).
  assert.match(gcode, /G1 Z19\.000/);
  assert.match(gcode, /G1 Z18\.000/);
  assert.match(gcode, /G1 Z17\.000/);
  // No negative-Z cutting plunge in thickness mode.
  const negatives = gcode.split('\n').filter(l => /^G1 Z-\d/.test(l.trim())).length;
  assert.equal(negatives, 0, 'thickness mode should not emit negative-Z plunges');
});

test('planer thickness mode refuses to remove the whole stock (it would cut the wasteboard)', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  for (const depth of [10, 5]) {
    const gcode = gen(planerBase({ mode: 'thickness', startingThickness: 5, depth, depthOfCut: 1 }));
    assert.match(gcode, /WARNING: Amount to Remove is the whole Starting Thickness or more, so the bit would cut into the wasteboard; nothing to cut/);
    assert.doesNotMatch(gcode, /^G1 /m);
  }
  assert.match(gen(planerBase({ mode: 'thickness', startingThickness: 5, depth: 4, depthOfCut: 1 })), /^G1 Z1\.000/m);
});

test('planer wasteboard mode disables overrun and insets by bit radius', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  // bit=6 → bitRadius=3. Machine=100×80 → tool center travels 3..97 in
  // X and 3..77 in Y so the cutter's outer edge stops at the machine
  // travel bounds (0..100 × 0..80).
  const gcode = gen(planerBase({
    mode: 'wasteboard', overrun: 10, width: 100, height: 80,
    origin: 'front-left', pattern: 'zigzagY', bitDiameter: 6
  }));
  assert.match(gcode, /^\(Mode: Wasteboard Surfacing\)/m);
  // First XY approach at (3, 3) — inset by bit radius, no overrun.
  assert.match(gcode, /G0 X3\.000 Y3\.000/);
  // Long-Y zigzag reaches Y=77 (80 - bit radius), not Y=80.
  assert.match(gcode, /G1 Y77\.000/);
  // Should NOT see Overrun in the header comments.
  assert.ok(!/^\(Overrun:/m.test(gcode), 'wasteboard mode should not emit an Overrun header line');
});

test('planer wasteboard leaves out the keepout zone plus the bit radius', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const base = {
    mode: 'wasteboard', width: 812, height: 1230, origin: 'front-left', pattern: 'zigzagY', stepoverPct: 40,
    depth: 0.5, depthOfCut: 0.5, bitDiameter: 6, feedRate: 2000, plungeFeedRate: 500,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
  };
  const zone = { name: 'ncSender', minX: 690, minY: 700, maxX: 812, maxY: 1230 };
  const g = gen(Object.assign({}, base, { keepouts: [zone] }));
  assert.match(g, /^\(Keepout zone left out: ncSender\)\n\(  machine X 690-812, Y 700-1230mm\)\n\(  kept clear by the bit radius plus 3mm\)$/m);
  assert.match(g, /Surfacing around the keepout in one continuous zigzag/);
  // Follow every cutting move: none may bring the bit's edge into the zone.
  let x = 0, y = 0, maxX = 0, maxY = 0;
  for (const line of g.split('\n')) {
    const mx = line.match(/X(-?[\d.]+)/), my = line.match(/Y(-?[\d.]+)/);
    const nx = mx ? +mx[1] : x, ny = my ? +my[1] : y;
    if (/^G1/.test(line) && (mx || my)) {
      // A straight move along one axis: its farthest corner from the zone's
      // corner is either end.
      for (const [px, py] of [[x, y], [nx, ny]]) {
        assert.ok(!(px > zone.minX - 6 + 1e-6 && py > zone.minY - 6 + 1e-6), `cut at ${px},${py} comes within 3 mm of the zone`);
      }
      if (x === nx) assert.ok(!(x > zone.minX - 6 + 1e-6 && Math.max(y, ny) > zone.minY - 6 + 1e-6), `stroke at X${x} crosses the zone`);
      if (y === ny) assert.ok(!(y > zone.minY - 6 + 1e-6 && Math.max(x, nx) > zone.minX - 6 + 1e-6), `stroke at Y${y} crosses the zone`);
      maxX = Math.max(maxX, nx); maxY = Math.max(maxY, ny);
    }
    x = nx; y = ny;
  }
  // The rest of the bed is still surfaced: right up to the machine limits
  // in front of the zone, and to the back beside it.
  assert.ok(maxX > 812 - 3 - 0.01 && maxY > 1230 - 3 - 0.01, `reaches ${maxX}, ${maxY}`);
  // No zone, or one off the bed, leaves the program as it was.
  const plain = gen(base);
  // A zone that's on but off the bed (as on a machine whose coordinates run
  // negative) cuts the same, and the header says it isn't avoided.
  const offBed = gen(Object.assign({}, base, { keepouts: [{ name: 'ncSender', minX: -812, minY: -1230, maxX: -690, maxY: -700 }] }));
  assert.match(offBed, /^\(Keepout zone outside the surfacing area, not avoided: ncSender\)\n\(  machine X -812--690, Y -1230--700mm\)$/m);
  assert.equal(offBed.split('\n').filter(l => !/^\((Keepout zone outside|  machine X)/.test(l)).join('\n'), plain);
  assert.equal(gen(Object.assign({}, base, { mode: 'depth', keepouts: [zone] })), gen(Object.assign({}, base, { mode: 'depth' })));
});

test('planer wasteboard leaves out every keepout zone given (ncSender and ATCi)', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const base = {
    mode: 'wasteboard', width: 812, height: 1230, origin: 'front-left', pattern: 'zigzagX', stepoverPct: 40,
    depth: 0.5, depthOfCut: 0.5, bitDiameter: 6, feedRate: 2000, plungeFeedRate: 500,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
  };
  const zones = [
    { name: 'ncSender', minX: 690, minY: 700, maxX: 812, maxY: 1230 },
    { name: 'ATCi', minX: 100, minY: 300, maxX: 250, maxY: 400 }
  ];
  const g = gen(Object.assign({}, base, { keepouts: zones }));
  assert.match(g, /Keepout zone left out: ncSender/);
  assert.match(g, /Keepout zone left out: ATCi\)\n\(  machine X 100-250, Y 300-400mm/);
  // Every cutting stroke keeps the bit (radius 3) clear of both zones.
  let x = 0, y = 0;
  for (const line of g.split('\n')) {
    const mx = line.match(/X(-?[\d.]+)/), my = line.match(/Y(-?[\d.]+)/);
    const nx = mx ? +mx[1] : x, ny = my ? +my[1] : y;
    if (/^G1/.test(line) && (mx || my)) {
      for (const z of zones) {
        const sx0 = Math.min(x, nx), sx1 = Math.max(x, nx), sy0 = Math.min(y, ny), sy1 = Math.max(y, ny);
        const overlaps = sx1 > z.minX - 3 + 1e-6 && sx0 < z.maxX + 3 - 1e-6 && sy1 > z.minY - 3 + 1e-6 && sy0 < z.maxY + 3 - 1e-6;
        assert.ok(!overlaps, `stroke ${x},${y} -> ${nx},${ny} enters ${z.name}`);
      }
    }
    x = nx; y = ny;
  }
});

// ---------- Jointer ----------
function jointerBase(overrides) {
  return Object.assign({
    length: 150, trimWidth: 1, numTrims: 3,
    feedAxis: 'x', cutDirection: 'conventional', overrun: 0,
    origin: 'front',
    depth: 5, depthOfCut: 5,
    bitDiameter: 6, feedRate: 1000, plungeFeedRate: 250,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
  }, overrides || {});
}

test('jointer front edge: conventional feeds +X, climb -X (uses length param)', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  const conv = gen(jointerBase({
    length: 150, feedAxis: 'x', cutDirection: 'conventional',
    trimWidth: 1, numTrims: 3, origin: 'front'
  }));
  // Conventional: feed +X, the 6 mm bit's edge clear of both ends; its
  // center 1 mm - radius in from the front edge.
  assert.match(conv, /G0 X-3\.000 Y-2\.000/);
  assert.match(conv, /G1 X153\.000/);

  const climb = gen(jointerBase({
    length: 150, feedAxis: 'x', cutDirection: 'climb',
    trimWidth: 1, numTrims: 3, origin: 'front'
  }));
  // Climb: feed -X, the other way.
  assert.match(climb, /G0 X153\.000 Y-2\.000/);
  assert.match(climb, /G1 X-3\.000/);
});

test('jointer origin front vs back flips stepover direction (feed X)', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  // front → +Y stepover. The 6 mm bit's edge at Y=1, 2, 3: centers -2, -1, 0.
  const front = gen(jointerBase({ feedAxis: 'x', origin: 'front', trimWidth: 1, numTrims: 3 }));
  assert.match(front, /G0 X-3\.000 Y-2\.000/);
  assert.match(front, /G0 X-3\.000 Y-1\.000/);
  assert.match(front, /G0 X-3\.000 Y0\.000/);
  // back → -Y stepover. Centers at Y=2, 1, 0; conventional runs -X.
  const back = gen(jointerBase({ feedAxis: 'x', origin: 'back', trimWidth: 1, numTrims: 3 }));
  assert.match(back, /G0 X153\.000 Y2\.000/);
  assert.match(back, /G0 X153\.000 Y1\.000/);
});

test('jointer origin left vs right flips stepover direction (feed Y)', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  // Left: material at +X, so conventional runs -Y.
  const left = gen(jointerBase({ feedAxis: 'y', origin: 'left', trimWidth: 1, numTrims: 3 }));
  assert.match(left, /G0 X-2\.000 Y153\.000/);
  assert.match(left, /G0 X-1\.000 Y153\.000/);
  const right = gen(jointerBase({ feedAxis: 'y', origin: 'right', trimWidth: 1, numTrims: 3 }));
  assert.match(right, /G0 X2\.000 Y-3\.000/);
});

test('jointer Both Ways alternates strokes, conventional first, across depth passes', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  const strokes = (g) => g.split('\n').map(l => l.trim()).filter(l => /^G[01] X/.test(l))
    .map(l => Number(l.match(/X(-?[\d.]+)/)[1]));
  // Front edge: conventional runs +X. 3 trims × 2 depth passes = 6 strokes,
  // each from 2 mm Overrun + the 3 mm radius before the stock to as far past it.
  const both = strokes(gen(jointerBase({ origin: 'front', cutDirection: 'both', overrun: 2, depth: 4, depthOfCut: 2 })));
  const conv = strokes(gen(jointerBase({ origin: 'front', cutDirection: 'conventional', overrun: 2, depth: 4, depthOfCut: 2 })));
  assert.equal(both.length, 12);
  for (let k = 0; k < 6; k++) {
    assert.deepEqual([both[2 * k], both[2 * k + 1]], k % 2 === 0 ? [-5, 155] : [155, -5], `stroke ${k}`);
    assert.deepEqual([conv[2 * k], conv[2 * k + 1]], [-5, 155]);
  }
  assert.match(gen(jointerBase({ cutDirection: 'both' })), /\(Cut Direction: both\)/);
});

// The bit's edge, not its center, goes Trim Width × k inside the edge zeroed
// on (the stock from 0 to Length along the trim axis, material on the far
// side of X0 / Y0), and every plunge is beside the stock, the bit's edge
// Overrun past its end. A user's 1 mm trim took the bit's radius instead.
test('jointer trims Trim Width per trim from the bit edge, plunging beside the stock', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial).generateJointerProgram;
    const k = imperial ? 1 / 25.4 : 1;
    for (const [axis, sides] of [['x', ['front', 'back']], ['y', ['left', 'right']]]) {
      for (const origin of sides) for (const cutDirection of ['conventional', 'climb', 'both']) {
        for (const bit of [3.175, 6, 6.35]) for (const [trim, n] of [[1, 1], [0.5, 1], [0.5, 3]]) {
          const p = jointerBase({ feedAxis: axis, origin, cutDirection, bitDiameter: bit * k, trimWidth: trim * k,
            numTrims: n, overrun: 2 * k, length: 410 * k, depth: 15.5 * k, depthOfCut: 3.175 * k });
          const lines = gen(p).split('\n').map(l => l.trim());
          const into = origin === 'front' || origin === 'left' ? 1 : -1;
          const cross = axis === 'x' ? 'Y' : 'X', along = axis === 'x' ? 'X' : 'Y';
          const word = (l, a) => Number(l.match(new RegExp(a + '(-?[\\d.]+)'))[1]);
          const where = `${imperial ? 'in' : 'mm'} ${origin} ${cutDirection} bit ${bit} trim ${trim}x${n}`;
          const strokes = [];
          lines.forEach((l, i) => { if (/^G1 Z-/.test(l)) strokes.push([lines[i - 3], lines[i + 1]]); });
          assert.equal(strokes.length, n * 5, where);
          strokes.forEach(([from, to], s) => {
            const trimNo = s % n + 1, center = word(from, cross);
            // The bit's edge on the material side, measured into the stock.
            const edgeIn = (center + into * bit * k / 2) * into;
            assert.ok(Math.abs(edgeIn - trimNo * trim * k) < 0.002 * k, `${where}: trim ${trimNo} edge ${edgeIn}`);
            assert.equal(word(to, cross), center, where);
            for (const end of [word(from, along), word(to, along)]) {
              const clear = Math.max(-end, end - 410 * k) - bit * k / 2;
              assert.ok(Math.abs(clear - 2 * k) < 0.002 * k, `${where}: bit edge ${clear} past the end`);
            }
          });
        }
      }
    }
  }
});

test('jointer refuses a Trim Width wider than the bit, and a missing bit', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  const wide = gen(jointerBase({ bitDiameter: 6.35, trimWidth: 10, numTrims: 2 }));
  assert.match(wide, /WARNING: Trim Width is more than the bit diameter/);
  assert.doesNotMatch(wide, /^G1 /m);
  assert.match(gen(jointerBase({ bitDiameter: 6.35, trimWidth: 6.35, numTrims: 2 })), /^G1 X/m);
  const noBit = gen(jointerBase({ bitDiameter: undefined }));
  assert.match(noBit, /WARNING: invalid parameters/);
  assert.doesNotMatch(noBit, /^G1 /m);
  assert.match(gen(jointerBase({})), /\(Trim: 1mm x 3 passes = 3mm total\)/);
});

test('jointer multi-depth × multi-trim: depth × numTrims plunges total', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  const gcode = gen(jointerBase({
    depth: 4, depthOfCut: 2, trimWidth: 1, numTrims: 3
  }));
  const plunges = gcode.split('\n').filter(l => /^G1 Z-\d/.test(l.trim())).length;
  assert.equal(plunges, 6, `expected 6 plunges (2 depths x 3 trims), got ${plunges}`);
});

// ---------- Cutter ----------
function cutterBase(overrides) {
  return Object.assign({
    axis: 'x', targetSize: 100, cuttingLength: 200,
    cutDirection: 'conventional', origin: 'front',
    depth: 5, depthOfCut: 5,
    bitDiameter: 6, feedRate: 1000, plungeFeedRate: 250,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
  }, overrides || {});
}

test('cutter feed X: tool travels X, cut line on Y at target + bitRadius', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  // axis=X → feed along X. target=100, cuttingLength=200, bitRadius=3
  // Cut line at Y = 100 + 3 = 103. The kept piece (Y 0..100) is on the
  // bit's -Y side, so conventional feeds -X: from X=200 to X=-5 (the bit
  // starts or ends a radius and 2 mm before the stock's corner at 0).
  const gcode = gen(cutterBase({
    axis: 'x', targetSize: 100, cuttingLength: 200, bitDiameter: 6,
    origin: 'front', depth: 5, depthOfCut: 5
  }));
  assert.match(gcode, /^\(QuickCut: Cutter\)/m);
  assert.match(gcode, /G0 X200\.000 Y103\.000/);
  assert.match(gcode, /G1 X-5\.000 Y103\.000/);
});

test('cutter feed Y: tool travels Y, cut line on X at target + bitRadius', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  // axis=Y → feed along Y. target=80, cuttingLength=150.
  const gcode = gen(cutterBase({
    axis: 'y', origin: 'left', targetSize: 80, cuttingLength: 150, bitDiameter: 6
  }));
  assert.match(gcode, /G0 X83\.000 Y-5\.000/);
  assert.match(gcode, /G1 X83\.000 Y150\.000/);
});

test('cutter origin back flips cut line to negative perpendicular', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  // axis=X, origin=back → cut line at Y = -(target + bitRadius).
  const gcode = gen(cutterBase({
    axis: 'x', origin: 'back', targetSize: 50, cuttingLength: 100, bitDiameter: 6
  }));
  assert.match(gcode, /G0 X-5\.000 Y-53\.000/);
  assert.match(gcode, /G1 X100\.000 Y-53\.000/);
});

test('cutter multi-pass depth repeats the same cut line deeper', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  const gcode = gen(cutterBase({
    depth: 6, depthOfCut: 2, axis: 'x', targetSize: 100, cuttingLength: 200
  }));
  const plunges = gcode.split('\n').filter(l => /^G1 Z-\d/.test(l.trim())).length;
  assert.equal(plunges, 3, `expected 3 plunges, got ${plunges}`);
  const cutLines = gcode.split('\n').filter(l => /^G1 X-5\.000 Y103\.000/.test(l.trim())).length;
  assert.equal(cutLines, 3, `expected 3 identical cut lines, got ${cutLines}`);
});

test('cutter climb reverses feed direction on feed axis', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  const gcode = gen(cutterBase({
    axis: 'x', cutDirection: 'climb', origin: 'front',
    targetSize: 100, cuttingLength: 200
  }));
  // Climb at a front origin: feed +X, from X=-5 (beside the stock) to X=200.
  assert.match(gcode, /G0 X-5\.000 Y103\.000/);
  assert.match(gcode, /G1 X200\.000 Y103\.000/);
});

// With the spindle clockwise from above (M3), a cut is conventional when
// the material is on the left of the bit's travel (each tooth's chip
// starts thin; G42 with M3) and climb when it's on the right (G41). For
// material in direction m, the conventional feed is (m.y, -m.x).
function feedVector(gcode) {
  const cut = gcode.split('\n').map(l => l.trim());
  const i = cut.findIndex(l => /^G1 X/.test(l));
  const to = cut[i].match(/X(-?[\d.]+) Y(-?[\d.]+)/).slice(1).map(Number);
  const from = cut.slice(0, i).reverse().find(l => /^G0 X/.test(l)).match(/X(-?[\d.]+) Y(-?[\d.]+)/).slice(1).map(Number);
  return [Math.sign(to[0] - from[0]), Math.sign(to[1] - from[1])];
}
const FACING = { front: [0, -1], back: [0, 1], left: [-1, 0], right: [1, 0] };
function expectedFeed(materialDir, cutDirection) {
  const s = cutDirection === 'conventional' ? 1 : -1;
  return [s * materialDir[1] || 0, -s * materialDir[0] || 0];
}

test('jointer cut direction matches the spindle rotation on every side', () => {
  const gen = makeQuickCutGenerator(false).generateJointerProgram;
  for (const [axis, sides] of [['x', ['front', 'back']], ['y', ['left', 'right']]]) {
    for (const origin of sides) for (const cutDirection of ['conventional', 'climb']) {
      // The trimmed edge faces `origin`; the material is the other way.
      const material = FACING[origin].map(v => -v);
      const got = feedVector(gen(jointerBase({ feedAxis: axis, origin, cutDirection })));
      assert.deepEqual(got, expectedFeed(material, cutDirection), `${axis} ${origin} ${cutDirection}`);
    }
  }
});

test('cutter cut direction matches the spindle rotation for the kept edge', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  for (const [axis, sides] of [['x', ['front', 'back']], ['y', ['left', 'right']]]) {
    for (const origin of sides) for (const cutDirection of ['conventional', 'climb']) {
      // The kept piece runs from the origin edge to the cut, so it's on
      // the origin side of the bit.
      const kept = FACING[origin];
      const got = feedVector(gen(cutterBase({ axis, origin, cutDirection })));
      assert.deepEqual(got, expectedFeed(kept, cutDirection), `${axis} ${origin} ${cutDirection}`);
    }
  }
});

test('cutter Both Ways alternates depth passes, conventional first', () => {
  const gen = makeQuickCutGenerator(false).generateCutterProgram;
  const moves = (g) => g.split('\n').map(l => l.trim()).filter(l => /^G[01] X/.test(l))
    .map(l => Number(l.match(/X(-?[\d.]+)/)[1]));
  // Front origin: conventional runs -X (X200 to X-5). 3 depth passes.
  const both = moves(gen(cutterBase({ origin: 'front', cutDirection: 'both', depth: 6, depthOfCut: 2 })));
  assert.deepEqual(both, [200, -5, -5, 200, 200, -5]);
  assert.match(gen(cutterBase({ cutDirection: 'both' })), /\(Cut Direction: both\)/);
});

// Where the bit is at each plunge from above Z0 into the cut (G1 Z-).
function plungeSpots(gcode) {
  const out = [];
  let x = 0, y = 0;
  for (const raw of gcode.split('\n')) {
    const line = raw.replace(/;.*$/, '').replace(/\(.*?\)/g, '').trim();
    const w = (l) => { const m = new RegExp(l + '(-?[\\d.]+)').exec(line); return m ? +m[1] : null; };
    if (/^G1 Z-/.test(line)) out.push([x, y]);
    x = w('X') ?? x; y = w('Y') ?? y;
  }
  return out;
}

// The Planer's Overrun is from the bit's edge, as its tip says ("the bit
// fully clears the stock"): no plunge puts the bit over the stock, which is
// 0..width x 0..height from a front-left origin.
test('planer plunges beside the stock, Overrun from the bit edge', () => {
  for (const imperial of [false, true]) {
    const k = imperial ? 1 / 25.4 : 1;
    const gen = makeQuickCutGenerator(imperial).generatePlanerProgram;
    for (const bit of [3.175, 6.35, 12.7, 25.4]) for (const overrun of [0, 2]) for (const cutDirection of ['conventional', 'climb', 'both'])
    for (const pattern of ['zigzagX', 'zigzagY', 'spiral']) {
      const p = planerBase({ width: 100 * k, height: 80 * k, overrun: overrun * k, bitDiameter: bit * k, pattern, cutDirection, depth: 2 * k, depthOfCut: 1 * k });
      const spots = plungeSpots(gen(p));
      assert.ok(spots.length > 0);
      for (const [x, y] of spots) {
        const dx = Math.max(-x, 0, x - 100 * k), dy = Math.max(-y, 0, y - 80 * k);
        const gap = Math.hypot(dx, dy) - bit * k / 2;
        assert.ok(gap >= overrun * k - 0.002 * k, `${imperial ? 'in' : 'mm'} bit ${bit} ${pattern} ${cutDirection}: bit edge ${gap} from the stock at ${x},${y}`);
      }
    }
  }
});

// The Cutter's X0 Y0 is the stock's corner: every plunge is before it, the
// bit's edge 2 mm clear, or at Cutting Length (past the stock, as its tip asks).
test('cutter plunges beside the stock, not on its corner', () => {
  for (const imperial of [false, true]) {
    const k = imperial ? 1 / 25.4 : 1;
    const gen = makeQuickCutGenerator(imperial).generateCutterProgram;
    for (const [axis, sides] of [['x', ['front', 'back']], ['y', ['left', 'right']]]) for (const origin of sides)
    for (const cutDirection of ['conventional', 'climb', 'both']) for (const bit of [3.175, 6.35, 12.7]) {
      const p = cutterBase({ axis, origin, cutDirection, bitDiameter: bit * k, targetSize: 100 * k, cuttingLength: 200 * k, depth: 6 * k, depthOfCut: 2 * k });
      const spots = plungeSpots(gen(p));
      assert.equal(spots.length, 3);
      for (const spot of spots) {
        const along = spot[axis === 'x' ? 0 : 1];
        const before = Math.abs(along + (bit / 2 + 2) * k) < 0.002 * k, after = Math.abs(along - 200 * k) < 0.002 * k;
        assert.ok(before || after, `${imperial ? 'in' : 'mm'} ${origin} ${cutDirection} bit ${bit}: plunge at ${along}`);
      }
    }
  }
});

// ---------- Degenerate case ----------
test('shape smaller than tool diameter warns and produces no cut', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 4, height: 4, cornerRadius: 0, cutType: 'inner',
    bitDiameter: 10 // way bigger than the shape
  }));
  assert.match(gcode, /WARNING: shape smaller than tool diameter/);
  assert.ok(!/\bG1 X.*Y/.test(gcode), 'should emit no cutting moves');
});

// ============================================================
// POLYGON
// ============================================================

function polygonBase(overrides) {
  return Object.assign({
    sides: 6, radius: 20, cutType: 'outer', origin: 'center',
    bitDiameter: 0, depth: 5, depthOfCut: 5,
    feedRate: 800, plungeFeedRate: 200,
    spindleRpm: 15000, spindleDelay: 1,
    mistM7: false, floodM8: false
  }, overrides || {});
}

// Flat moves only: not the ramps in, which carry a Z.
function countG1XY(gcode) {
  return gcode.split('\n').filter(l => /^G1\s+X.*Y/.test(l.trim()) && !/ Z/.test(l)).length;
}

test('polygon: emits N G1 vertex moves per depth pass (hexagon → 6 per pass)', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, depth: 5, depthOfCut: 5 })); // 1 pass
  assert.equal(countG1XY(gcode), 6, 'hexagon = 6 vertex G1s in one pass');
});

test('polygon: sides count reflects in output for triangle and dodecagon', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const tri = gen(polygonBase({ sides: 3, depth: 5, depthOfCut: 5 }));
  const dodec = gen(polygonBase({ sides: 12, depth: 5, depthOfCut: 5 }));
  assert.equal(countG1XY(tri), 3);
  assert.equal(countG1XY(dodec), 12);
  assert.match(tri, /Polygon \[3-sided\]/);
  assert.match(dodec, /Polygon \[12-sided\]/);
});

test('polygon: multi-pass depth repeats vertex loop', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  // 3 passes × 6 vertices = 18 vertex moves
  const gcode = gen(polygonBase({ sides: 6, depth: 6, depthOfCut: 2 }));
  assert.equal(countG1XY(gcode), 18);
});

test('polygon: hexagon with bitDiameter=0 has vertices on the circumscribed circle', () => {
  // No bit compensation → path radius = input radius. First vertex sits
  // at angle (π/n - π/2) = 0 for n=6 → (R, 0) offset around center. But
  // origin=center puts polygon centered on 0,0, and startAngle for n=6
  // is -60° so first vertex is at (R·cos(-60°), R·sin(-60°)) = (10, -17.32).
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, radius: 20, cutType: 'outer', bitDiameter: 0 }));
  assert.match(gcode, /G0 X10\.000 Y-17\.32[01]/);
});

test('polygon: inner cut shrinks the path by bitRadius/cos(π/n)', () => {
  // Hexagon R=20, bit dia=3.175 → tool r=1.5875. cos(π/6)=0.866.
  // apothem shrinks by tool r: 17.3205 - 1.5875 = 15.733.
  // path R = 15.733 / 0.866 = 18.167.
  // First vertex angle -60°: (18.167·0.5, 18.167·-0.866) = (9.083, -15.733).
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, radius: 20, cutType: 'inner', bitDiameter: 3.175 }));
  assert.match(gcode, /G0 X9\.083 Y-15\.7[23]/);
});

test('polygon: outer cut grows the path by bitRadius/cos(π/n)', () => {
  // Same math but +: apothem 17.3205 + 1.5875 = 18.908, path R = 21.833.
  // First vertex: (21.833·0.5, 21.833·-0.866) = (10.917, -18.908).
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, radius: 20, cutType: 'outer', bitDiameter: 3.175 }));
  assert.match(gcode, /G0 X10\.917 Y-18\.90[78]/);
});

test('polygon: origin=front-left pins finished polygon front-left corner to (0,0)', () => {
  // Hexagon R=20 flat-top: actual bbox is 40 × 34.64 (not 40 × 40 — sin
  // extremes only reach ±0.866R). front-left of that bbox = (-20, -17.32)
  // in polygon-local coords, so polygon center in machine = (20, 17.32).
  // First vertex (angle -60°): center + (10, -17.32) = (30, 0).
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, radius: 20, origin: 'front-left', bitDiameter: 0 }));
  assert.match(gcode, /G0 X30\.000 Y0\.000/);
});

test('polygon: shape smaller than tool warns and emits no cut', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, radius: 2, cutType: 'inner', bitDiameter: 10 }));
  assert.match(gcode, /WARNING: polygon smaller than tool diameter/);
  assert.equal(countG1XY(gcode), 0);
});

test('polygon: startAngleDeg=90 rotates the polygon by +90°', () => {
  // Hexagon with 0° start angle: first vertex at (10, -17.321).
  // With +90° rotation, first vertex rotates 90° CCW: (17.321, 10).
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 6, radius: 20, startAngleDeg: 90, cutType: 'outer', bitDiameter: 0 }));
  assert.match(gcode, /G0 X17\.32[01] Y10\.000/);
});

test('polygon clearing: steps down from the cleared floor without lifting between passes', () => {
  // Like rectangle clearing: after each pass the bit moves back to the
  // innermost ring along the floor and plunges one Depth of Cut, rather
  // than lifting to safe Z and plunging from 2mm above the stock.
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  for (const cornerRadius of [0, 5]) {
    const lines = gen(polygonBase({
      sides: 6, radius: 20, cutType: 'clearing', bitDiameter: 6, stepoverPct: 40,
      depth: 6, depthOfCut: 2, cornerRadius
    })).split('\n');
    const plunges = lines.filter(l => /^G1 Z/.test(l));
    assert.deepEqual(plunges.map(l => l.split(' ')[1]), ['Z0.000', 'Z-2.000', 'Z-4.000'], 'cornerRadius ' + cornerRadius);
    for (let i = 1; i < plunges.length; i++) {
      const k = lines.indexOf(plunges[i]);
      assert.match(lines[k - 1], /^G0 X\S+ Y\S+$/, 'cornerRadius ' + cornerRadius + ': hop along the floor');
      assert.match(lines[k - 2], /^G[123] X/, 'cornerRadius ' + cornerRadius + ': no lift after the pass');
    }
    assert.equal(lines.filter(l => /^G0 Z/.test(l) && !/G53/.test(l)).length, 3, 'cornerRadius ' + cornerRadius + ': lifts only before and after the pocket');
  }
});

test('polygon clearing: pattern (linear 2x2) emits 4 instances', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({
    sides: 6, radius: 8, cutType: 'clearing', bitDiameter: 3, stepoverPct: 50,
    depth: 5, depthOfCut: 5,
    pattern: { enabled: true, style: 'linear', xDist: 25, yDist: 25, xCount: 2, yCount: 2 }
  }));
  assert.match(gcode, /Polygon \[6-sided, clearing\] x 4/);
  assert.match(gcode, /Instance 1\/4/);
  assert.match(gcode, /Instance 4\/4/);
});

test('polygon: pattern (linear 2x2) emits 4 instances', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({
    sides: 6, radius: 10, depth: 5, depthOfCut: 5, bitDiameter: 0,
    pattern: { enabled: true, style: 'linear', xDist: 30, yDist: 30, xCount: 2, yCount: 2 }
  }));
  // 4 instances × 6 vertices each = 24 G1 vertex moves
  assert.equal(countG1XY(gcode), 24);
  assert.match(gcode, /Instance 1\/4/);
  assert.match(gcode, /Instance 4\/4/);
});

test('polygon: clearing emits concentric shrinking polygons', () => {
  // Hexagon R=10 (dia 20), bit dia=3, stepover 50% → step = 1.5.
  // apothem = 10 * cos(π/6) = 8.66; outer path apothem = 8.66 - 1.5 = 7.16.
  // Rings step inward by 1.5 apothem each until ≤ toolRadius (1.5).
  // So apo passes: 7.16, 5.66, 4.16, 2.66, 1.16 → 5 rings.
  // Each ring closes 6 vertices → 30 G1 vertex moves.
  // Plus 4 "between-ring" G1 hops (5 rings, first has no hop) — 4 extra G1s.
  // Total G1 with X and Y = 30 + 4 = 34.
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({
    sides: 6, radius: 10, cutType: 'clearing', bitDiameter: 3,
    stepoverPct: 50, depth: 5, depthOfCut: 5
  }));
  assert.match(gcode, /Polygon \[6-sided, clearing\]/);
  assert.match(gcode, /Stepover: 50%/);
  const g1Count = countG1XY(gcode);
  assert.ok(g1Count >= 30 && g1Count <= 40, `expected ~34 G1 XY moves, got ${g1Count}`);
});

// Points (of `pts`) that no straight cutting move below Z0 brings within
// the bit's radius: material a clearing leaves behind.
function uncutPoints(gcode, toolRadius, pts) {
  const segs = []; let x = 0, y = 0, z = 0;
  for (const line of gcode.split('\n')) {
    const m = line.match(/^G([0-3])\b/); if (!m) continue;
    const get = (c, v) => { const w = line.match(new RegExp(c + '(-?[\\d.]+)')); return w ? +w[1] : v; };
    const nx = get('X', x), ny = get('Y', y), nz = get('Z', z);
    if (m[1] === '1' && Math.max(z, nz) < 0) segs.push([x, y, nx, ny]);
    x = nx; y = ny; z = nz;
  }
  const dist = (p, s) => {
    const dx = s[2] - s[0], dy = s[3] - s[1], L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((p[0] - s[0]) * dx + (p[1] - s[1]) * dy) / L)) : 0;
    return Math.hypot(p[0] - s[0] - t * dx, p[1] - s[1] - t * dy);
  };
  return pts.filter(p => segs.every(s => dist(p, s) > toolRadius + 1e-3));
}

test('polygon clearing: a high stepover still clears the middle', () => {
  // Square, 6mm bit, 85% stepover: the rings used to stop 4.85mm from the
  // middle (more than the 3mm bit radius), leaving a post there. The last
  // ring now sits a bit radius from the middle.
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 4, radius: 40, cutType: 'clearing', bitDiameter: 6, stepoverPct: 85, depth: 1, depthOfCut: 1 }));
  const grid = [];
  for (let px = -5; px <= 5; px += 0.5) for (let py = -5; py <= 5; py += 0.5) grid.push([px, py]);
  assert.deepEqual(uncutPoints(gcode, 3, grid), []);
});

test('polygon clearing: rings close enough together to clear a triangle\'s corners', () => {
  // Past r * (1 + cos(π/3)) = 1.5r apart (75% stepover), neighbouring rings
  // leave an island between them in each corner, on the corner's bisector.
  // Sample each corner's bisector, from the triangle's centre out to the
  // outer ring's corner. (Origin 'center' is the middle of the bounding
  // box, so the triangle's own centre isn't at X0 Y0.)
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  for (const stepoverPct of [80, 90]) {
    const gcode = gen(polygonBase({ sides: 3, radius: 40, cutType: 'clearing', bitDiameter: 6, stepoverPct, depth: 1, depthOfCut: 1 }));
    const corners = gcode.split('\n').filter(l => /^G1 X/.test(l)).slice(-3).map(l => [+l.match(/X(-?[\d.]+)/)[1], +l.match(/Y(-?[\d.]+)/)[1]]);
    const cx = (corners[0][0] + corners[1][0] + corners[2][0]) / 3, cy = (corners[0][1] + corners[1][1] + corners[2][1]) / 3;
    const pts = [];
    for (const [qx, qy] of corners) for (let t = 0; t <= 1; t += 0.01) pts.push([cx + (qx - cx) * t, cy + (qy - cy) * t]);
    assert.deepEqual(uncutPoints(gcode, 3, pts), [], 'stepover ' + stepoverPct);
  }
});

test('polygon clearing: rounded corners near the bit radius still generate', () => {
  // The rings used to land a hair over the bit radius and add an empty
  // ring after it, which threw before anything was emitted.
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 3, radius: 30, cornerRadius: 2, startAngleDeg: 13, cutType: 'clearing', bitDiameter: 6, stepoverPct: 50, depth: 2, depthOfCut: 1 }));
  assert.match(gcode.trim(), /M30/);
  assert.ok(!/NaN/.test(gcode));
});

test('rectangle clearing: a high stepover still clears the centre line', () => {
  // 80 × 50, 6mm bit, 75% stepover: the levels used to stop 4mm either side
  // of the centre line, leaving a 2mm strip along it.
  const gcode = makeQuickCutGenerator(false).generateRectangleProgram(baseParams({
    width: 80, height: 50, cutType: 'clearing', bitDiameter: 6, stepoverPct: 75, depth: 1, depthOfCut: 1
  }));
  const line = [];
  for (let px = -30; px <= 30; px += 0.5) line.push([px, 0]);
  assert.deepEqual(uncutPoints(gcode, 3, line), []);
});

test('polygon: closes back to first vertex (last G1 equals first G0)', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const gcode = gen(polygonBase({ sides: 5, radius: 15, cutType: 'outer', bitDiameter: 0 }));
  const lines = gcode.split('\n').map(l => l.trim());
  const firstG0 = lines.find(l => /^G0 X-?\d/.test(l));
  const g1xy = lines.filter(l => /^G1 X-?\d.*Y-?\d/.test(l));
  const lastG1 = g1xy[g1xy.length - 1];
  const xy = s => {
    const x = parseFloat(s.match(/X(-?\d+\.?\d*)/)[1]);
    const y = parseFloat(s.match(/Y(-?\d+\.?\d*)/)[1]);
    return [x, y];
  };
  const [fx, fy] = xy(firstG0);
  const [lx, ly] = xy(lastG1);
  assert.ok(Math.abs(fx - lx) < 1e-3 && Math.abs(fy - ly) < 1e-3,
    `perimeter should close: first (${fx},${fy}) vs last (${lx},${ly})`);
});

// ---------- Imperial: G0/G1 moves that start an arc keep 5 decimals ----------
// A circle 0.187" with a 1/16" bit put the rapid at X0.125 (3 decimals) while
// the arcs used radius 0.12475: 0.00025" (0.006 mm) apart -> error:33.
test('imperial circle: arc start matches the move before it (reported case)', () => {
  const gcode = makeQuickCutGenerator(true).generateCircleProgram(circleBase({
    diameter: 0.187, cutType: 'outer', bitDiameter: 0.0625,
    depth: 0.25, depthOfCut: 0.03, feedRate: 20, plungeFeedRate: 10
  }));
  assert.match(gcode, /^G0 X0\.12475 Y0\.00000$/m);
  assert.ok(maxArcRadiusDelta(gcode) < GRBL_ARC_TOLERANCE_INCH);
});

test('imperial circle clearing, circles and rounded rectangles stay within grbl arc tolerance', () => {
  const g = makeQuickCutGenerator(true);
  for (const gcode of [
    g.generateCircleClearingProgram(circleBase({ diameter: 0.937, cutType: 'inner', bitDiameter: 0.0625, depth: 0.1, depthOfCut: 0.05 })),
    g.generateCircleProgram(circleBase({ diameter: 1.313, cutType: 'inner', bitDiameter: 0.125, depth: 0.1, depthOfCut: 0.05 })),
    g.generateRectangleProgram(baseParams({ width: 2.187, height: 1.313, cornerRadius: 0.187, cutType: 'inner', bitDiameter: 0.0625, depth: 0.1, depthOfCut: 0.05, feedRate: 30, plungeFeedRate: 5 })),
  ]) {
    const worst = maxArcRadiusDelta(gcode);
    assert.ok(worst < GRBL_ARC_TOLERANCE_INCH, `arc radius mismatch ${worst} in`);
  }
});

// ---------- Comments must not nest ----------
// A G-code comment ends at the first ')'. "(Origin (start side): left)" left
// ": left)" as G-code: error:1, and the job stopped on line 5.
const nestedComment = /\([^)]*\(/;

for (const origin of ['left', 'right', 'front', 'back']) {
  test(`cutter program has no nested comments (origin ${origin})`, () => {
    const gcode = makeQuickCutGenerator(false).generateCutterProgram(
      cutterBase({ axis: origin === 'left' || origin === 'right' ? 'y' : 'x', origin }));
    for (const line of gcode.split('\n')) assert.doesNotMatch(line, nestedComment, line);
    assert.match(gcode, /^\(Origin \[start side\]: /m);
  });
}

test('header comments turn any parentheses into brackets', () => {
  const lines = makeQuickCutGenerator(false).programHeader(
    { bitDiameter: 6, feedRate: 1000, spindleRpm: 15000, cutType: 'outside (profile)' },
    { shapeLabel: 'Test (shape)', extraComments: ['a (b (c)) d'] });
  for (const line of lines) assert.doesNotMatch(line, nestedComment, line);
  assert.ok(lines.includes('(a [b [c]] d)'));
  assert.ok(lines.includes('(QuickCut: Test [shape])'));
});

// ---------- Each pass plunges only its own step ----------
// Every pass used to rapid to 2 mm above the surface and plunge slowly all
// the way down, through material earlier passes had already removed.
function approachHeights(gcode) {
  // The G0 Z right before each slow plunge (G1 Z... with the plunge feed).
  const lines = gcode.split('\n'), out = [];
  for (let i = 1; i < lines.length; i++)
    if (/^G1 Z-?[\d.]+ F250\b/.test(lines[i]) && /^G0 Z/.test(lines[i - 1]))
      out.push(Number(lines[i - 1].slice(4)));
  return out;
}

test('cutter: each pass rapids to 2 mm above the previous pass floor', () => {
  const gcode = makeQuickCutGenerator(false).generateCutterProgram(
    cutterBase({ depth: 6, depthOfCut: 2 }));
  assert.deepEqual(approachHeights(gcode), [2, 0, -2]);
  assert.match(gcode, /^G1 Z-6\.000 F250/m);
});

test('cutter imperial: the 2 mm clearance is in inches', () => {
  const gcode = makeQuickCutGenerator(true).generateCutterProgram(
    cutterBase({ depth: 0.3, depthOfCut: 0.1 }));
  const h = approachHeights(gcode);
  assert.equal(h.length, 3);
  assert.ok(Math.abs(h[0] - 0.079) < 1e-3 && Math.abs(h[1] - (0.079 - 0.1)) < 1e-3, String(h));
});

// ---------- Keyhole ----------
//
// Single plunge at the hole, forward along the slot, retrace to the
// hole, retract there. X0 Y0 is the (first) plunge hole.
function keyholeBase(overrides) {
  return Object.assign({
    bitDiameter: 9.5, slotLength: 10, startAngleDeg: 90, depth: 8,
    feedRate: 600, plungeFeedRate: 150,
    spindleRpm: 18000, spindleDelay: 1,
    mistM7: false, floodM8: false
  }, overrides || {});
}

// Motion lines after the startup block, as [cmd, x, y, z] with modal X/Y.
function keyholeMoves(gcode) {
  let pos = { x: null, y: null };
  const out = [];
  for (const raw of gcode.split('\n')) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!/^G[01]\b/.test(line) || /^G53/.test(line)) continue;
    const z = line.match(/Z(-?[\d.]+)/);
    pos = parseXY(line, pos);
    out.push({ cmd: line.slice(0, 2), x: pos.x, y: pos.y, z: z ? parseFloat(z[1]) : null, xy: /[XY]/.test(line) });
  }
  return out;
}

test('keyhole: single plunge, slot out, retrace, retract at the hole', () => {
  const gcode = makeQuickCutGenerator(false).generateKeyholeProgram(keyholeBase());
  const lines = gcode.split('\n').map(l => l.trim());
  const plunges = lines.filter(l => /^G1 Z-/.test(l));
  assert.deepEqual(plunges, ['G1 Z-8.000 F150']);
  const i = lines.indexOf('G1 Z-8.000 F150');
  assert.equal(lines[i + 1], 'G1 X0.000 Y10.000 F600');
  assert.equal(lines[i + 2], 'G1 X0.000 Y0.000 ; Retrace to plunge hole');
  assert.equal(lines[i + 3], 'G0 Z5.000');
  assert.match(gcode, /\(Origin: plunge hole center\)/);
});

test('keyhole: slot follows startAngleDeg', () => {
  const gcode = makeQuickCutGenerator(false).generateKeyholeProgram(keyholeBase({ startAngleDeg: 30, slotLength: 20 }));
  const m = gcode.match(/^G1 X(-?[\d.]+) Y(-?[\d.]+) F600$/m);
  assert.ok(Math.abs(parseFloat(m[1]) - 20 * Math.cos(Math.PI / 6)) < 0.001);
  assert.ok(Math.abs(parseFloat(m[2]) - 10) < 0.001);
});

test('keyhole pattern: first hole at X0 Y0, every retract at its own hole', () => {
  const gcode = makeQuickCutGenerator(false).generateKeyholeProgram(keyholeBase({
    origin: 'hole',
    pattern: { enabled: true, style: 'linear', xDist: 50, yDist: 0, xCount: 3, yCount: 1, angle: 36 }
  }));
  assert.match(gcode, /\(Instance 1\/3 at X0\.000 Y0\.000\)/);
  const moves = keyholeMoves(gcode);
  const plunges = moves.filter(m => m.cmd === 'G1' && m.z !== null && m.z < 0);
  assert.equal(plunges.length, 3);
  // Retract (G0 Z after a cut) always happens where that instance plunged.
  for (let k = 0; k < moves.length; k++) {
    if (moves[k].cmd === 'G1' && moves[k].z !== null && moves[k].z < 0) {
      const hole = moves[k];
      const retract = moves.slice(k).find(m => m.cmd === 'G0' && m.z !== null);
      assert.equal(retract.x, hole.x);
      assert.equal(retract.y, hole.y);
    }
  }
  // Holes 50 apart along 36°.
  const dx = plunges[1].x - plunges[0].x, dy = plunges[1].y - plunges[0].y;
  assert.ok(Math.abs(Math.hypot(dx, dy) - 50) < 0.002);
  assert.ok(Math.abs(Math.atan2(dy, dx) * 180 / Math.PI - 36) < 0.01);
});

test('keyhole pattern rotation turns each slot', () => {
  const gen = makeQuickCutGenerator(false).generateKeyholeProgram;
  const circ = gen(keyholeBase({
    startAngleDeg: 0, slotLength: 10,
    pattern: { enabled: true, style: 'circular-follow', count: 4, radius: 40, startAngle: 0 }
  }));
  // Instance 2 sits at 90°, so its slot points +Y from (0, 40).
  assert.match(circ, /\(Instance 2\/4 at X0\.000 Y40\.000 rot=90\.000 deg\)\nG0 X0\.000 Y40\.000\n[\s\S]*?G1 X-?0\.000 Y50\.000 F600/);

  const row = gen(keyholeBase({
    startAngleDeg: 90, slotLength: 10,
    pattern: { enabled: true, style: 'linear', xDist: 30, yDist: 0, xCount: 2, yCount: 1, angle: 36, rotateShapes: true }
  }));
  const ends = [...row.matchAll(/^G1 X(-?[\d.]+) Y(-?[\d.]+) F600$/mg)];
  // First slot: 10 at 90°+36° from the origin.
  assert.ok(Math.abs(parseFloat(ends[0][1]) - 10 * Math.cos(126 * Math.PI / 180)) < 0.001);
  assert.ok(Math.abs(parseFloat(ends[0][2]) - 10 * Math.sin(126 * Math.PI / 180)) < 0.001);
});

test('keyhole imperial scales clearance heights to inches', () => {
  const gcode = makeQuickCutGenerator(true).generateKeyholeProgram(keyholeBase({ slotLength: 0.5, depth: 0.375 }));
  assert.match(gcode, /^G20\b/m);
  assert.match(gcode, /^G0 Z0\.197$/m);
  assert.match(gcode, /^G0 Z0\.079$/m);
  assert.match(gcode, /^G1 Z-0\.375 F150$/m);
});

test('keyhole with zero slot length warns and cuts nothing', () => {
  const gcode = makeQuickCutGenerator(false).generateKeyholeProgram(keyholeBase({ slotLength: 0 }));
  assert.match(gcode, /WARNING/);
  assert.ok(!/^G1 /m.test(gcode));
});

// Regression: Circular (Path Direction) turns each copy, so the pattern's
// outer boundary must use each copy's rotated footprint. The old anchor
// used the unrotated 20×10 size for every copy, so with origin=front-left
// the 90°-turned bottom copy (20 tall) overhung Y0 by 5 mm.
test('circular-follow with a corner origin keeps every cut inside the origin corner', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const extents = (gcode) => {
    const pts = [...gcode.matchAll(/^G1 X(-?[\d.]+) Y(-?[\d.]+)/mg)].map(m => [+m[1], +m[2]]);
    return {
      minX: Math.min(...pts.map(p => p[0])), maxX: Math.max(...pts.map(p => p[0])),
      minY: Math.min(...pts.map(p => p[1])), maxY: Math.max(...pts.map(p => p[1]))
    };
  };
  const params = (origin) => baseParams({
    width: 20, height: 10, cornerRadius: 0, cutType: 'outer', bitDiameter: 0,
    depth: 1, depthOfCut: 1, origin,
    pattern: { enabled: true, style: 'circular-follow', count: 4, radius: 40, startAngle: 0 }
  });
  const fl = extents(gen(params('front-left')));
  assert.ok(Math.abs(fl.minX) < 0.001 && Math.abs(fl.minY) < 0.001, JSON.stringify(fl));
  assert.ok(Math.abs(fl.maxY - 100) < 0.001, JSON.stringify(fl));
  const br = extents(gen(params('back-right')));
  assert.ok(Math.abs(br.maxX) < 0.001 && Math.abs(br.maxY) < 0.001, JSON.stringify(br));
});

// ---------- Holding tabs ----------

// Walk the program and return every cutting move as { z, len, inTab },
// where len is the XY length (arcs measured along the arc) and inTab
// marks moves between a "; Tab" lift and the drop back down.
function cutPieces(gcode) {
  let pos = { x: 0, y: 0 }, z = null, inTab = false;
  const out = [];
  for (const raw of gcode.split('\n')) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!/^G[0123]\b/.test(line) || /^G53/.test(line)) continue;
    const zm = line.match(/Z(-?[\d.]+)/);
    if (zm) { z = parseFloat(zm[1]); inTab = /; Tab/.test(raw); }
    if (/^G[23]\b/.test(line)) {
      const a = parseArc(line);
      const cx = pos.x + a.i, cy = pos.y + a.j;
      let sweep = Math.atan2(a.endY - cy, a.endX - cx) - Math.atan2(pos.y - cy, pos.x - cx);
      if (sweep <= 1e-9) sweep += 2 * Math.PI;
      out.push({ z, len: Math.hypot(a.i, a.j) * sweep, inTab });
      pos = { x: a.endX, y: a.endY };
      continue;
    }
    const next = parseXY(line, pos);
    if (line.startsWith('G1')) out.push({ z, len: Math.hypot(next.x - pos.x, next.y - pos.y), inTab });
    pos = next;
  }
  return out;
}

const tabSpan = (gcode) => cutPieces(gcode).filter(q => q.inTab).reduce((s, q) => s + q.len, 0);

const TABS = { count: 4, width: 5, height: 2 };

for (const [name, gen, extra] of [
  ['rectangle', 'generateRectangleProgram', { width: 60, height: 40 }],
  ['rounded rectangle', 'generateRectangleProgram', { width: 60, height: 40, cornerRadius: 10 }],
  ['circle', 'generateCircleProgram', { diameter: 50 }],
  ['polygon', 'generatePolygonProgram', { diameter: 50, sides: 6 }]
]) {
  test(`tabs on a ${name}: final passes lift over each tab for tab width + bit`, () => {
    const g = makeQuickCutGenerator(false);
    const p = baseParams(Object.assign({ depth: 6, depthOfCut: 2.5, tabs: TABS }, extra));
    const gcode = g[gen](p);
    assert.match(gcode, /\(Tabs: 4 x 5mm wide, 2mm high\)/);
    assert.ok(maxArcRadiusDelta(gcode) < GRBL_ARC_TOLERANCE_MM, 'arcs stay consistent');
    // Passes reach 4 (the tab top) untabbed; the 5 and 6 passes are tabbed.
    // A tab across the start point lifts twice (start and end of the lap).
    const lifts = (gcode.match(/; Tab$/mg) || []).length;
    assert.ok(lifts === 2 * TABS.count || lifts === 2 * (TABS.count + 1), String(lifts));
    for (const q of cutPieces(gcode)) {
      if (q.inTab) assert.equal(q.z, -4);
    }
    assert.ok(cutPieces(gcode).some(q => q.z === -6 && !q.inTab));
    const expected = 2 * TABS.count * (TABS.width + p.bitDiameter);
    assert.ok(Math.abs(tabSpan(gcode) - expected) < 0.01, `${tabSpan(gcode)} vs ${expected}`);
  });
}

test('tabs off, or on a clearing cut, leave the program unchanged', () => {
  const g = makeQuickCutGenerator(false);
  for (const [gen, extra] of [
    ['generateRectangleProgram', { cornerRadius: 5 }],
    ['generateCircleProgram', { diameter: 40 }],
    ['generatePolygonProgram', { diameter: 40, sides: 5 }]
  ]) {
    const p = baseParams(extra);
    const plain = g[gen](p);
    assert.equal(g[gen](Object.assign({}, p, { tabs: null })), plain);
    assert.equal(g[gen](Object.assign({}, p, { tabs: Object.assign({}, TABS, { height: 5 }) })), plain,
      'tab height ≥ depth is ignored');
    const clearing = Object.assign({}, p, { cutType: 'clearing' });
    assert.equal(g[gen](Object.assign({}, clearing, { tabs: TABS })), g[gen](clearing));
  }
});

test('rotated rectangle tabs follow the shape', () => {
  const g = makeQuickCutGenerator(false);
  const p = baseParams({
    width: 60, height: 40, cornerRadius: 6, depth: 3, depthOfCut: 3, tabs: TABS,
    pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 1, xDist: 100, angle: 33, rotateShapes: true }
  });
  const gcode = g.generateRectangleProgram(p);
  assert.ok(maxArcRadiusDelta(gcode) < GRBL_ARC_TOLERANCE_MM);
  assert.equal((gcode.match(/; Tab$/mg) || []).length, 2 * (TABS.count + 1), 'bottom tab spans the start');
  const span = tabSpan(gcode);
  assert.ok(Math.abs(span - 2 * TABS.count * (TABS.width + p.bitDiameter)) < 0.01, String(span));
});

test('circle tabs: helix stops at the tab top, deeper passes ramp in at the start', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateCircleProgram(baseParams({ diameter: 50, depth: 6, depthOfCut: 2.5, tabs: TABS }));
  const helix = gcode.slice(0, gcode.indexOf('\nG1 '));
  const helixZ = [...helix.matchAll(/^G3 .* Z(-?[\d.]+) F/mg)].map(m => +m[1]);
  assert.equal(Math.min(...helixZ), -4);
  // From the tab top, along the circle and back (a G2), down to each pass.
  assert.match(gcode, /^G1 Z-4\.000 F200\nG3 \S+ \S+ \S+ \S+ Z-4\.500 F800\nG2 X\S+ Y0\.00000 \S+ \S+ Z-5\.000$/m);
  assert.match(gcode, /^G1 Z-5\.000 F200\nG3 \S+ \S+ \S+ \S+ Z-5\.500 F800\nG2 X\S+ Y0\.00000 \S+ \S+ Z-6\.000$/m);
  assert.doesNotMatch(gcode, /^G1 Z-[56]\.000 F200\nG3 X\S+ Y\S+ I\S+ J\S+ F/m);
});

test('tabs too wide for the path warn and are dropped', () => {
  const g = makeQuickCutGenerator(false);
  const some = g.generateCircleProgram(baseParams({ diameter: 20, depth: 3, tabs: { count: 8, width: 6, height: 1 } }));
  assert.match(some, /WARNING: only \d of 8 tabs fit/);
  const none = g.generateCircleProgram(baseParams({ diameter: 10, depth: 3, cutType: 'inner', tabs: { count: 2, width: 20, height: 1 } }));
  assert.match(none, /WARNING: tabs too wide/);
  assert.doesNotMatch(none, /; Tab/);
});

test('imperial tabs use inch Z values', () => {
  const g = makeQuickCutGenerator(true);
  const gcode = g.generateRectangleProgram(baseParams({
    width: 3, height: 2, bitDiameter: 0.25, depth: 0.75, depthOfCut: 0.25,
    feedRate: 60, plungeFeedRate: 20, tabs: { count: 4, width: 0.25, height: 0.125 }
  }));
  assert.match(gcode, /^G1 Z-0\.625 F20 ; Tab$/m);
  assert.ok(maxArcRadiusDelta(gcode) < GRBL_ARC_TOLERANCE_INCH);
});

// ---------- Drill ----------

function drillBase(overrides) {
  return Object.assign({
    bitDiameter: 5, depth: 10, peckDepth: 0, peckMode: 'clear', dwell: 0,
    feedRate: 600, plungeFeedRate: 150,
    spindleRpm: 18000, spindleDelay: 1,
    mistM7: false, floodM8: false
  }, overrides || {});
}

test('drill without peck: one plunge per hole, then retract', () => {
  const gcode = makeQuickCutGenerator(false).generateDrillProgram(drillBase());
  const z = keyholeMoves(gcode).filter(m => m.z != null).map(m => m.cmd + m.z);
  assert.deepEqual(z, ['G05', 'G02', 'G1-10', 'G05']);
  assert.match(gcode, /\(Peck: none\)/);
});

test('drill full-retract peck clears chips and re-enters just above the bottom', () => {
  const gcode = makeQuickCutGenerator(false).generateDrillProgram(drillBase({ peckDepth: 4 }));
  const z = keyholeMoves(gcode).filter(m => m.z != null).map(m => m.cmd + m.z);
  assert.deepEqual(z, ['G05', 'G02', 'G1-4', 'G02', 'G0-3.5', 'G1-8', 'G02', 'G0-7.5', 'G1-10', 'G05']);
});

test('drill short-retract peck only backs off to break the chip', () => {
  const gcode = makeQuickCutGenerator(false).generateDrillProgram(drillBase({ peckDepth: 4, peckMode: 'break', dwell: 0.5 }));
  const z = keyholeMoves(gcode).filter(m => m.z != null).map(m => m.cmd + m.z);
  assert.deepEqual(z, ['G05', 'G02', 'G1-4', 'G0-3.5', 'G1-8', 'G0-7.5', 'G1-10', 'G05']);
  assert.match(gcode, /^G1 Z-10\.000 F150\nG4 P0\.5 ; Dwell\nG0 Z5\.000$/m);
});

test('drill pattern: origin anchors the box around all the holes, as on Circle', () => {
  const g = makeQuickCutGenerator(false);
  const params = (origin) => drillBase({
    origin, pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 32, angle: 90 }
  });
  const holes = (gcode) => [...gcode.matchAll(/^G0 X(-?[\d.]+) Y(-?[\d.]+)$/mg)].map(m => [+m[1], +m[2]]);
  // A row along +Y, 32 apart. Center (the default) is the middle hole.
  assert.deepEqual(holes(g.generateDrillProgram(params())), [[0, -32], [0, 0], [0, 32]]);
  assert.match(g.generateDrillProgram(params()), /\(Origin: center\)/);
  // Front-left is the corner of the holes' box, a hole radius (2.5) out.
  assert.deepEqual(holes(g.generateDrillProgram(params('front-left'))), [[2.5, 2.5], [2.5, 34.5], [2.5, 66.5]]);
  assert.equal((g.generateDrillProgram(params()).match(/^G1 Z-10\.000/mg) || []).length, 3);
});

test('drill origin on a picked hole: column/row for grids, copy number for circular', () => {
  const g = makeQuickCutGenerator(false);
  const holes = (gcode) => [...gcode.matchAll(/^G0 X(-?[\d.]+) Y(-?[\d.]+)$/mg)].map(m => [+m[1], +m[2]]);
  const grid = (xCount, origin) => drillBase({
    origin, pattern: { enabled: true, style: 'linear', xCount, yCount: 2, xDist: 10, yDist: 20 }
  });
  // Column 2, row 2 of a 3 x 2 grid becomes X0 Y0.
  const gcode = g.generateDrillProgram(grid(3, 'hole:2,2'));
  assert.deepEqual(holes(gcode), [[-10, -20], [0, -20], [10, -20], [-10, 0], [0, 0], [10, 0]]);
  assert.match(gcode, /\(Origin: hole at column 2, row 2\)/);
  // Adding a column keeps the same hole as the origin.
  assert.deepEqual(holes(g.generateDrillProgram(grid(4, 'hole:2,2')))[5], [0, 0]);
  // A hole the pattern no longer has falls back to center.
  const gone = g.generateDrillProgram(grid(3, 'hole:5,1'));
  assert.match(gone, /\(Origin: center \[picked hole not in pattern\]\)/);
  assert.deepEqual(holes(gone), holes(g.generateDrillProgram(grid(3, 'center'))));
  // Circular: hole 3 of 4 (at 180 degrees) is X0 Y0.
  const circ = g.generateDrillProgram(drillBase({
    origin: 'hole:3', pattern: { enabled: true, style: 'circular', count: 4, radius: 50 }
  }));
  assert.deepEqual(holes(circ)[2], [0, 0]);
  assert.deepEqual(holes(circ)[0], [100, 0]);
  assert.match(circ, /\(Origin: hole 3\)/);
});

test('extent spacing spreads copies evenly from first to last center', () => {
  const g = makeQuickCutGenerator(false);
  const xs = (p) => g.computePatternPositions(p).map(q => +q.x.toFixed(6));
  // 5 copies over 400: 100 apart, last one at 400.
  const ext = { enabled: true, style: 'linear', xCount: 5, yCount: 1, xDist: 400, yDist: 0, spacing: 'extent' };
  assert.deepEqual(xs(ext), [0, 100, 200, 300, 400]);
  // Same positions as spacing mode with 100.
  assert.deepEqual(g.computePatternPositions(ext),
    g.computePatternPositions(Object.assign({}, ext, { xDist: 100, spacing: 'spacing' })));
  // Y extent too, at an angle: the far corner is the extent along / across the row.
  const ang = { enabled: true, style: 'linear', xCount: 3, yCount: 3, xDist: 60, yDist: 40, angle: 90, spacing: 'extent' };
  const last = g.computePatternPositions(ang).pop();
  assert.ok(Math.abs(last.x - -40) < 1e-9 && Math.abs(last.y - 60) < 1e-9, JSON.stringify(last));
  // A count of 1 has no spacing.
  assert.deepEqual(xs(Object.assign({}, ext, { xCount: 1 })), [0]);
  // Honeycomb: the extent runs from the first row to the last.
  const honey = { enabled: true, style: 'honeycomb', xCount: 3, yCount: 5, xDist: 80, yDist: 60, spacing: 'extent' };
  const pts = g.computePatternPositions(honey);
  // Main (unshifted) rows run 0..80; the shifted rows overhang by half
  // a spacing unless Symmetric Ends trims them.
  assert.equal(Math.max(...pts.filter(q => q.y % 30 === 0).map(q => q.x)), 80);
  assert.equal(Math.max(...pts.map(q => q.y)), 60);
  assert.deepEqual(pts, g.computePatternPositions(Object.assign({}, honey, { xDist: 40, yDist: 15, spacing: 'spacing' })));
  // Extent can be set for one axis alone.
  const mixed = { enabled: true, style: 'linear', xCount: 5, yCount: 3, xDist: 400, yDist: 30, xExtent: true };
  assert.deepEqual(g.computePatternPositions(mixed), g.computePatternPositions(Object.assign({}, mixed, { xDist: 100, xExtent: false })));
  const mixedY = Object.assign({}, mixed, { xDist: 100, yDist: 60, xExtent: false, yExtent: true });
  assert.deepEqual(g.computePatternPositions(mixedY), g.computePatternPositions(Object.assign({}, mixed, { xDist: 100, xExtent: false })));
  assert.ok(pts.some(q => q.x === 20 && q.y === 15), 'shifted row at half the worked-out spacing');
});

test('extent pattern header gives the extent and the spacing it works out to', () => {
  const gcode = makeQuickCutGenerator(false).generateDrillProgram(drillBase({
    pattern: { enabled: true, style: 'linear', xCount: 4, yCount: 2, xDist: 100, yDist: 25, spacing: 'extent' }
  }));
  assert.match(gcode, /\(Pattern: Linear 4x2 \[extent X=100, Y=25; dX=33\.3333, dY=25\]\)/);
  // One axis in extent: the other gives its spacing.
  const xOnly = makeQuickCutGenerator(false).generateDrillProgram(drillBase({
    pattern: { enabled: true, style: 'linear', xCount: 4, yCount: 2, xDist: 100, yDist: 25, xExtent: true }
  }));
  assert.match(xOnly, /\(Pattern: Linear 4x2 \[extent X=100; dX=33\.3333, dY=25\]\)/);
  // Gap mode: the header also gives the gap asked for.
  const gapped = makeQuickCutGenerator(false).generateDrillProgram(drillBase({
    pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 2, xDist: 13, yDist: 25, xGap: 8 }
  }));
  assert.match(gapped, /\(Pattern: Linear 2x2 \[dX=13, dY=25; gap X=8\]\)/);
  assert.equal((gcode.match(/^\(Hole \d+\/8 /mg) || []).length, 8);
});

test('circular Total Angle: full circle unchanged, partial arc ends on both ends, negative is clockwise', () => {
  const g = makeQuickCutGenerator(false);
  const degs = (p) => g.computePatternPositions(p).map(q => +(Math.atan2(q.y, q.x) * 180 / Math.PI).toFixed(6));
  const base = { enabled: true, style: 'circular', count: 5, radius: 50, startAngle: 0 };
  // Missing, 360 and the old behaviour all match.
  assert.deepEqual(g.computePatternPositions(Object.assign({}, base, { totalAngle: 360 })), g.computePatternPositions(base));
  assert.deepEqual(degs(base), [0, 72, 144, -144, -72]);
  // 5 copies over 90: 22.5 apart, the last on 90.
  assert.deepEqual(degs(Object.assign({}, base, { totalAngle: 90 })), [0, 22.5, 45, 67.5, 90]);
  // Negative: clockwise from the start.
  assert.deepEqual(degs(Object.assign({}, base, { startAngle: 90, totalAngle: -90 })), [90, 67.5, 45, 22.5, 0]);
  // -360: full circle, clockwise.
  assert.deepEqual(degs(Object.assign({}, base, { totalAngle: -360 })), [0, -72, -144, 144, 72]);
  // Path Direction turns each copy to its own angle on the arc.
  const follow = g.computePatternPositions(Object.assign({}, base, { style: 'circular-follow', totalAngle: 180, count: 3 }));
  assert.deepEqual(follow.map(q => q.rotDeg), [0, 90, 180]);
});

test('Path Direction: the first copy is unturned whatever the Start Angle', () => {
  const g = makeQuickCutGenerator(false);
  const rots = (startAngle) => g.computePatternPositions({ enabled: true, style: 'circular-follow', count: 4, radius: 30, startAngle })
    .map(q => +q.rotDeg.toFixed(6));
  assert.deepEqual(rots(0), [0, 90, 180, 270]);
  assert.deepEqual(rots(90), [0, 90, 180, 270]);
  // The positions still start at the Start Angle.
  const first = g.computePatternPositions({ enabled: true, style: 'circular-follow', count: 4, radius: 30, startAngle: 90 })[0];
  assert.ok(Math.abs(first.x) < 1e-9 && Math.abs(first.y - 30) < 1e-9);
});

test('circular Total Angle shows in the header only when it is not 360', () => {
  const g = makeQuickCutGenerator(false);
  const pat = (t) => drillBase({ pattern: { enabled: true, style: 'circular', count: 4, radius: 30, startAngle: 10, totalAngle: t } });
  assert.match(g.generateDrillProgram(pat(120)), /\(Pattern: Circular \[Identical\] n=4 r=30 start=10 deg total=120 deg\)/);
  assert.match(g.generateDrillProgram(pat(360)), /\(Pattern: Circular \[Identical\] n=4 r=30 start=10 deg\)/);
});

test('rectangle Start Angle turns the cut about its center; 0 is unchanged', () => {
  const g = makeQuickCutGenerator(false);
  const xy = (gcode) => [...gcode.matchAll(/^G[0123] X(-?[\d.]+) Y(-?[\d.]+)/mg)].map(m => [+m[1], +m[2]]);
  const ext = (pts) => [Math.max(...pts.map(q => Math.abs(q[0]))), Math.max(...pts.map(q => Math.abs(q[1])))];
  for (const cutType of ['outer', 'inner', 'clearing']) {
    const base = baseParams({ width: 50, height: 30, cornerRadius: 0, cutType, bitDiameter: 6 });
    assert.equal(g.generateRectangleProgram(Object.assign({}, base, { startAngleDeg: 0 })), g.generateRectangleProgram(base), cutType);
    // At 90 the 50-wide side runs along Y: the extents swap.
    const [ex, ey] = ext(xy(g.generateRectangleProgram(base)));
    const [rx, ry] = ext(xy(g.generateRectangleProgram(Object.assign({}, base, { startAngleDeg: 90 }))));
    assert.ok(Math.abs(rx - ey) < 1e-3 && Math.abs(ry - ex) < 1e-3, cutType + ' ' + [ex, ey, rx, ry]);
  }
  const turned = g.generateRectangleProgram(baseParams({ width: 50, height: 30, cutType: 'outer', bitDiameter: 6, startAngleDeg: 30 }));
  assert.match(turned, /\(Corner Radius: 0mm, Start Angle: 30 deg\)/);
  // Front-left origin anchors the turned part's box (the part's own
  // corners), so the Outer tool path's square corner, 3 out on each
  // side, pokes past it by the difference of the two turned boxes.
  const fl = xy(g.generateRectangleProgram(baseParams({ width: 50, height: 30, cutType: 'outer', bitDiameter: 6, startAngleDeg: 30, origin: 'front-left' })));
  const c30 = Math.cos(Math.PI / 6), s30 = Math.sin(Math.PI / 6);
  const poke = (28 * c30 + 18 * s30) - (25 * c30 + 15 * s30);
  assert.ok(Math.abs(Math.min(...fl.map(q => q[0])) + poke) < 2e-3, String(Math.min(...fl.map(q => q[0]))));
});

test('polygon Corner Radius: arcs about the core polygon, offset by the bit; 0 is unchanged', () => {
  const g = makeQuickCutGenerator(false);
  const base = (o) => baseParams(Object.assign({ sides: 6, diameter: 60, startAngleDeg: 0, cutType: 'outer', bitDiameter: 6, depth: 4, depthOfCut: 2 }, o));
  const xy = (gcode) => [...gcode.matchAll(/^G[0123] X(-?[\d.]+) Y(-?[\d.]+)/mg)].map(m => [+m[1], +m[2]]);
  const arcR = (gcode) => [...gcode.matchAll(/^G3 X-?[\d.]+ Y-?[\d.]+ I(-?[\d.]+) J(-?[\d.]+)(?![^\n]* Z)/mg)].map(m => +Math.hypot(+m[1], +m[2]).toFixed(3));
  for (const cutType of ['outer', 'inner', 'clearing']) {
    assert.equal(g.generatePolygonProgram(base({ cutType, cornerRadius: 0 })), g.generatePolygonProgram(base({ cutType })), cutType);
  }
  // Outer, radius 5, bit 3 radius: every corner arc is 8; one per corner per pass.
  const outer = g.generatePolygonProgram(base({ cornerRadius: 5 }));
  assert.match(outer, /\(Start Angle: 0 deg, Corner Radius: 5mm\)/);
  const radii = arcR(outer);
  assert.equal(radii.length, 6 * 2);
  assert.ok(radii.every(r => Math.abs(r - 8) < 2e-3), radii.join(','));
  // The tool stays a bit radius outside the part's box: front-left origin puts it at -3.
  // (Arcs are sampled: a corner's extreme point is partway round it.)
  const traced = (gcode) => {
    const pts = []; let x = 0, y = 0;
    for (const m of gcode.matchAll(/^(G[0123]) X(-?[\d.]+) Y(-?[\d.]+)(?: I(-?[\d.]+) J(-?[\d.]+))?/mg)) {
      const ex = +m[2], ey = +m[3];
      if (m[1] === 'G3') {
        const cx = x + +m[4], cy = y + +m[5], r = Math.hypot(x - cx, y - cy);
        let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ey - cy, ex - cx);
        if (a1 <= a0) a1 += 2 * Math.PI;
        for (let k = 0; k <= 32; k++) { const a = a0 + (a1 - a0) * k / 32; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
      } else pts.push([ex, ey]);
      x = ex; y = ey;
    }
    return pts;
  };
  const fl = traced(g.generatePolygonProgram(base({ cornerRadius: 5, origin: 'front-left' })));
  assert.ok(Math.abs(Math.min(...fl.map(q => q[0])) + 3) < 2e-3, String(Math.min(...fl.map(q => q[0]))));
  assert.ok(Math.abs(Math.min(...fl.map(q => q[1])) + 3) < 2e-3, String(Math.min(...fl.map(q => q[1]))));
  // Inner with a corner no bigger than the bit's radius: the sharp path.
  const sharp = g.generatePolygonProgram(base({ cutType: 'inner', cornerRadius: 2 }));
  assert.equal(arcR(sharp).length, 0);
  assert.deepEqual(xy(sharp), xy(g.generatePolygonProgram(base({ cutType: 'inner' }))));
  // Inner with a bigger corner: arcs of corner - bit radius.
  assert.ok(arcR(g.generatePolygonProgram(base({ cutType: 'inner', cornerRadius: 7 }))).every(r => Math.abs(r - 4) < 2e-3));
  // Clearing: the outer ring is rounded (radius 7 - 3), the inner rings sharp; ends lifted.
  const clr = g.generatePolygonProgram(base({ cutType: 'clearing', cornerRadius: 7, stepoverPct: 40 }));
  assert.ok(arcR(clr).length > 0 && arcR(clr).every(r => r <= 4 + 2e-3), arcR(clr).join(','));
  assert.ok(!/NaN/.test(clr));
  assert.match(clr.trim(), /M30/);
  // Tabs follow the rounded path.
  const tabbed = g.generatePolygonProgram(base({ cornerRadius: 5, tabs: { count: 3, width: 4, height: 2 } }));
  assert.equal((tabbed.match(/; Tab$/mg) || []).length, 3);
  assert.ok(!/NaN/.test(tabbed));
});

test('inner corners tighter than the bit say what the bit leaves, outer ones do not', () => {
  const g = makeQuickCutGenerator(false);
  const rect = (o) => g.generateRectangleProgram(baseParams(Object.assign({ width: 50, height: 30, bitDiameter: 6.35 }, o)));
  assert.match(rect({ cutType: 'inner', cornerRadius: 2 }), /\(Corner Radius: 2mm \[the bit leaves 3\.175mm\]\)/);
  assert.match(rect({ cutType: 'clearing', cornerRadius: 0 }), /\(Corner Radius: 0mm \[the bit leaves 3\.175mm\]\)/);
  assert.match(rect({ cutType: 'inner', cornerRadius: 5 }), /\(Corner Radius: 5mm\)/);
  assert.match(rect({ cutType: 'outer', cornerRadius: 0 }), /\(Corner Radius: 0mm\)/);
  const poly = (o) => g.generatePolygonProgram(baseParams(Object.assign({ sides: 6, diameter: 60, bitDiameter: 6.35 }, o)));
  assert.match(poly({ cutType: 'inner' }), /\(Start Angle: 0 deg, Corner Radius: 0mm \[the bit leaves 3\.175mm\]\)/);
  assert.match(poly({ cutType: 'outer' }), /\(Start Angle: 0 deg\)/);
  // The cut itself doesn't change.
  const strip = (t) => t.split('\n').filter(l => !/^\(/.test(l)).join('\n');
  assert.equal(strip(rect({ cutType: 'inner', cornerRadius: 2 })), strip(rect({ cutType: 'inner', cornerRadius: 0 })));
});

test('origin on a picked corner or the polygon center', () => {
  const g = makeQuickCutGenerator(false);
  const xy = (gcode) => [...gcode.matchAll(/^G[0123] X(-?[\d.]+) Y(-?[\d.]+)(?![^\n]* Z)/mg)].map(m => [+m[1], +m[2]]);
  // Rectangle 50 x 30, Outer, bit 6: corner 1 (front-left) at X0 Y0 puts
  // the tool path's corner 3 out on both axes, like the front-left dot.
  const rect = (o) => g.generateRectangleProgram(baseParams(Object.assign({ width: 50, height: 30, cutType: 'outer', bitDiameter: 6 }, o)));
  assert.deepEqual(xy(rect({ origin: 'corner:1' })), xy(rect({ origin: 'front-left' })));
  assert.match(rect({ origin: 'corner:3' }), /\(Origin: corner 3\)/);
  assert.deepEqual(xy(rect({ origin: 'corner:3' })), xy(rect({ origin: 'back-right' })));
  // Turned 90: corner 1 (was front-left) is now at the front-right of the box.
  const turned = xy(rect({ origin: 'corner:1', startAngleDeg: 90 }));
  assert.ok(Math.abs(Math.max(...turned.map(q => q[0])) - 3) < 1e-3 && Math.abs(Math.min(...turned.map(q => q[1])) + 3) < 1e-3, JSON.stringify(turned.slice(0, 3)));
  // Polygon: a triangle's own center is not its box center.
  const tri = (o) => g.generatePolygonProgram(baseParams(Object.assign({ sides: 3, diameter: 40, cutType: 'outer', bitDiameter: 2 }, o)));
  assert.match(tri({ origin: 'shape-center' }), /\(Origin: shape center\)/);
  assert.notDeepEqual(xy(tri({ origin: 'shape-center' })), xy(tri({ origin: 'center' })));
  // Shape center: the vertices sit on a circle about X0 Y0 (path radius).
  const pts = xy(tri({ origin: 'shape-center' })).slice(0, 4);
  const r = pts.map(q => Math.hypot(q[0], q[1]));
  assert.ok(r.every(v => Math.abs(v - r[0]) < 1e-3), r.join(','));
  // Corner 2 of the triangle (the top one, at 90 degrees) is at X0 Y0: the
  // sharp outer path's matching vertex is straight above it.
  const c2 = xy(tri({ origin: 'corner:2' }));
  assert.ok(c2.some(q => Math.abs(q[0]) < 1e-3 && q[1] > 0), JSON.stringify(c2.slice(0, 4)));
  // A corner the shape doesn't have falls back to center.
  assert.match(tri({ origin: 'corner:5' }), /\(Origin: center \[picked corner not on shape\]\)/);
  assert.deepEqual(xy(tri({ origin: 'corner:5' })), xy(tri({ origin: 'center' })));
});

test('origin inset: the cut moves inward from a corner or edge origin, never for center or a picked point', () => {
  const g = makeQuickCutGenerator(false);
  const xy = (gcode) => [...gcode.matchAll(/^G[0123] X(-?[\d.]+) Y(-?[\d.]+)/mg)].map(m => [+m[1], +m[2]]);
  const ext = (pts) => ({ minX: Math.min(...pts.map(q => q[0])), maxX: Math.max(...pts.map(q => q[0])), minY: Math.min(...pts.map(q => q[1])), maxY: Math.max(...pts.map(q => q[1])) });
  const rect = (o) => g.generateRectangleProgram(baseParams(Object.assign({ width: 50, height: 30, cutType: 'outer', bitDiameter: 6 }, o)));
  // Inset 0 is today's output.
  for (const origin of ['front-left', 'center', 'back-center']) {
    assert.equal(rect({ origin, inset: 0 }), rect({ origin }), origin);
  }
  // Front-left, inset 10: the part's box starts at X10 Y10, so the outer
  // tool path (3 out) starts at 7.
  let e = ext(xy(rect({ origin: 'front-left', inset: 10 })));
  assert.ok(Math.abs(e.minX - 7) < 1e-3 && Math.abs(e.minY - 7) < 1e-3, JSON.stringify(e));
  assert.match(rect({ origin: 'front-left', inset: 10 }), /\(Origin: front-left, inset 10mm\)/);
  // Back-right: inward is -X and -Y.
  e = ext(xy(rect({ origin: 'back-right', inset: 10 })));
  assert.ok(Math.abs(e.maxX + 7) < 1e-3 && Math.abs(e.maxY + 7) < 1e-3, JSON.stringify(e));
  // Front-center: only Y moves; X stays centred.
  e = ext(xy(rect({ origin: 'front-center', inset: 10 })));
  assert.ok(Math.abs(e.minX + 28) < 1e-3 && Math.abs(e.maxX - 28) < 1e-3 && Math.abs(e.minY - 7) < 1e-3, JSON.stringify(e));
  // Left-center: only X.
  e = ext(xy(rect({ origin: 'left-center', inset: 10 })));
  assert.ok(Math.abs(e.minX - 7) < 1e-3 && Math.abs(e.minY + 18) < 1e-3, JSON.stringify(e));
  // Center and a picked corner ignore it (and say nothing about it).
  assert.equal(rect({ origin: 'center', inset: 10 }), rect({ origin: 'center' }));
  assert.equal(rect({ origin: 'corner:1', inset: 10 }), rect({ origin: 'corner:1' }));
  // Juice groove: 300 x 200 board, groove 10 in from the edges = a 280 x 180
  // Inner (perimeter) groove centreline box... with a 6 mm bit, Inner keeps
  // the tool 3 inside: path from X13 Y13.
  e = ext(xy(rect({ width: 280, height: 180, cutType: 'inner', origin: 'front-left', inset: 10 })));
  assert.ok(Math.abs(e.minX - 13) < 1e-3 && Math.abs(e.maxX - 287) < 1e-3, JSON.stringify(e));
});

test('origin inset on Circle, Polygon, Drill and Keyhole', () => {
  const g = makeQuickCutGenerator(false);
  const xy = (gcode) => [...gcode.matchAll(/^G[0123] X(-?[\d.]+) Y(-?[\d.]+)/mg)].map(m => [+m[1], +m[2]]);
  // Circle D25 outer, bit 6 (path radius 15.5), back-right inset 5: centre
  // at (-17.5, -17.5); the start point (rightmost) at X -2.
  const circ = g.generateCircleProgram(baseParams({ diameter: 25, cutType: 'outer', bitDiameter: 6, origin: 'back-right', inset: 5 }));
  assert.ok(xy(circ).some(q => Math.abs(q[0] + 2) < 1e-3 && Math.abs(q[1] + 17.5) < 1e-3), JSON.stringify(xy(circ).slice(0, 4)));
  assert.match(circ, /\(Origin: back-right, inset 5mm\)/);
  // Polygon box shifts the same way as with no inset, plus the inset.
  const poly = (o) => xy(g.generatePolygonProgram(baseParams(Object.assign({ sides: 6, diameter: 40, cutType: 'outer', bitDiameter: 2, origin: 'front-left' }, o))));
  const a = poly({}), b = poly({ inset: 4 });
  assert.ok(a.every((q, i) => Math.abs(b[i][0] - q[0] - 4) < 1e-3 && Math.abs(b[i][1] - q[1] - 4) < 1e-3));
  // Drill: first hole a bit radius plus the inset in from X0 Y0.
  const drill = g.generateDrillProgram(drillBase({ origin: 'front-left', inset: 4, pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 2, xDist: 20, yDist: 20 } }));
  assert.match(drill, /^G0 X6\.500 Y6\.500$/m);
  assert.match(drill, /\(Origin: front-left, inset 4mm\)/);
  // A picked hole ignores it.
  const picked = drillBase({ origin: 'hole:1,1', pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 2, xDist: 20, yDist: 20 } });
  assert.equal(g.generateDrillProgram(Object.assign({}, picked, { inset: 4 })), g.generateDrillProgram(picked));
  // Keyhole: box origins take it, the plunge hole doesn't.
  const key = (o) => g.generateKeyholeProgram(Object.assign({ bitDiameter: 10, slotLength: 20, startAngleDeg: 90, depth: 8, feedRate: 300, plungeFeedRate: 100, spindleRpm: 1, spindleDelay: 0 }, o));
  assert.equal(key({ origin: 'hole', inset: 5 }), key({ origin: 'hole' }));
  assert.match(key({ origin: 'front-left', inset: 5 }), /^G0 X10\.000 Y10\.000$/m);
});

test('pattern position keys follow cutting order, honeycomb shifted rows are even rows', () => {
  const g = makeQuickCutGenerator(false);
  const honey = { enabled: true, style: 'honeycomb', xCount: 3, yCount: 3, xDist: 10, yDist: 10, hexTrim: true };
  assert.deepEqual(g.patternPositionKeys(honey), ['1,1', '2,1', '3,1', '1,2', '2,2', '1,3', '2,3', '3,3']);
  assert.equal(g.patternPositionKeys(honey).length, g.computePatternPositions(honey).length);
  assert.deepEqual(g.patternPositionKeys({ enabled: false }), ['1,1']);
});

test('a single drill hole at the center origin is at X0 Y0', () => {
  const gcode = makeQuickCutGenerator(false).generateDrillProgram(drillBase());
  assert.match(gcode, /^G0 X0\.000 Y0\.000$/m);
});

test('drill imperial scales clearance and back-off to inches', () => {
  const gcode = makeQuickCutGenerator(true).generateDrillProgram(drillBase({ depth: 0.5, peckDepth: 0.2, plungeFeedRate: 10 }));
  assert.match(gcode, /^G20\b/m);
  assert.match(gcode, /^G0 Z0\.079 ; Clear chips$/m);
  assert.match(gcode, /^G0 Z-0\.180$/m);
  assert.match(gcode, /^G1 Z-0\.500 F10$/m);
});

test('drill with zero depth warns and cuts nothing', () => {
  const gcode = makeQuickCutGenerator(false).generateDrillProgram(drillBase({ depth: 0 }));
  assert.match(gcode, /WARNING/);
  assert.ok(!/^G1 /m.test(gcode));
});

// The middle of each tab's lifted span on the final pass, which starts
// at the first plunge to full depth (always 3 in these tests).
function tabEnds(gcode) {
  const lines = gcode.split('\n');
  const finalPass = Math.max(lines.indexOf('G1 Z-3.000 F200'), lines.indexOf('G1 Z-1.000 F200 ; Tab') + 1);
  let pos = { x: 0, y: 0 };
  for (let i = 0; i < finalPass; i++) if (/^G[0123] /.test(lines[i])) pos = parseXY(lines[i], pos);
  const tabs = [];
  for (let i = finalPass + 1; i < lines.length && !/^G0 Z/.test(lines[i]); i++) {
    if (/; Tab$/.test(lines[i])) tabs.push({ from: pos });
    else if (/^G1 Z/.test(lines[i]) && tabs.length && !tabs[tabs.length - 1].to) tabs[tabs.length - 1].to = pos;
    if (/^G[0123] .*[XY]/.test(lines[i])) pos = parseXY(lines[i], pos);
  }
  return tabs.filter(t => t.to).map(t => ({ x: (t.from.x + t.to.x) / 2, y: (t.from.y + t.to.y) / 2 }));
}

test('4 tabs on a rectangle sit in the middle of each side, not on corners', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateRectangleProgram(baseParams({ width: 50, height: 30, bitDiameter: 6, depth: 3, depthOfCut: 3, tabs: TABS }));
  const mids = tabEnds(gcode).map(p => [Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100]);
  // Outer path is 56 × 36 around the center: right, top and left tabs
  // are whole spans mid-side.
  assert.deepEqual(mids, [[28, 0], [0, 18], [-28, 0]]);
  // The bottom tab is centered on the start point, so the tabbed pass
  // starts and ends lifted over it: the plunge only reaches the tab top.
  const lines = gcode.split('\n');
  const pass = lines.indexOf('G1 Z-1.000 F200 ; Tab');
  assert.ok(pass > 0);
  assert.match(lines[pass + 1], /^G1 X5\.500 Y-18\.000 F800$/);
  assert.ok(!lines.includes('G1 Z-3.000 F200 ; Tab'));
  const lastZ = lines.slice(pass).filter(l => /^G[01] Z/.test(l));
  assert.deepEqual(lastZ.slice(-2), ['G1 Z-1.000 F200 ; Tab', 'G0 Z5.000']);
});

test('polygon tabs sit mid-edge, away from the vertices', () => {
  const g = makeQuickCutGenerator(false);
  const p = baseParams({ diameter: 60, sides: 6, bitDiameter: 6, depth: 3, depthOfCut: 3, tabs: Object.assign({}, TABS, { count: 3 }) });
  const geomR = (30 * Math.cos(Math.PI / 6) + 3) / Math.cos(Math.PI / 6);
  for (const m of tabEnds(g.generatePolygonProgram(p))) {
    // A mid-edge point is the apothem from the center.
    assert.ok(Math.abs(Math.hypot(m.x, m.y) - geomR * Math.cos(Math.PI / 6)) < 0.01, JSON.stringify(m));
  }
});

test('rounded rectangle tabs move off the corner arcs onto the sides', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateRectangleProgram(baseParams({ width: 60, height: 40, cornerRadius: 10, bitDiameter: 6, depth: 3, depthOfCut: 3, tabs: Object.assign({}, TABS, { count: 8 }) }));
  for (const m of tabEnds(gcode)) {
    // On a side: x or y sits on the 66 × 46 path's straight edges.
    assert.ok(Math.abs(Math.abs(m.x) - 33) < 0.01 || Math.abs(Math.abs(m.y) - 23) < 0.01, JSON.stringify(m));
  }
});

test('keyhole origin defaults to the plunge hole', () => {
  const g = makeQuickCutGenerator(false);
  const params = keyholeBase({ pattern: { enabled: true, style: 'linear', xDist: 50, yDist: 0, xCount: 2, yCount: 1 } });
  assert.equal(g.generateKeyholeProgram(params), g.generateKeyholeProgram(Object.assign({}, params, { origin: 'hole' })));
  assert.match(g.generateKeyholeProgram(params), /\(Origin: plunge hole center\)/);
});

test('keyhole origin anchors the bounding box of the cut footprint', () => {
  const g = makeQuickCutGenerator(false);
  // Head 9.5 (R 4.75), slot 10 toward +Y: one keyhole spans 9.5 × 19.5.
  const extents = (origin, extra) => {
    const moves = keyholeMoves(g.generateKeyholeProgram(keyholeBase(Object.assign({ origin }, extra))))
      .filter(m => m.cmd === 'G1' && m.xy);
    const xs = moves.map(m => m.x), ys = moves.map(m => m.y);
    // Tool-center extents grown by the head radius = the cut footprint.
    return { minX: Math.min(...xs) - 4.75, maxX: Math.max(...xs) + 4.75,
             minY: Math.min(...ys) - 4.75, maxY: Math.max(...ys) + 4.75 };
  };
  const near = (a, b) => Math.abs(a - b) < 0.002;
  const fl = extents('front-left');
  assert.ok(near(fl.minX, 0) && near(fl.minY, 0) && near(fl.maxX, 9.5) && near(fl.maxY, 19.5), JSON.stringify(fl));
  const c = extents('center');
  assert.ok(near(c.minX, -4.75) && near(c.maxY, 9.75), JSON.stringify(c));
  // Circular (Path Direction) turns each slot with its copy (90° + the
  // copy's angle, so tangent to the circle here). The whole pattern's
  // footprint is anchored, with no overhang past the corner: holes and
  // slot ends all lie within ±30, so it spans 60 + 9.5.
  const br = extents('back-right', { pattern: { enabled: true, style: 'circular-follow', count: 4, radius: 30, startAngle: 0 } });
  assert.ok(near(br.maxX, 0) && near(br.maxY, 0), JSON.stringify(br));
  assert.ok(near(br.minX, -69.5) && near(br.minY, -69.5), JSON.stringify(br));
});

// ---------- Slot ----------

function slotBase(overrides) {
  return Object.assign({
    slotType: 'straight', length: 60, width: 10, angleDeg: 0,
    cutType: 'inner', origin: 'center',
    bitDiameter: 6, depth: 6, depthOfCut: 3,
    feedRate: 800, plungeFeedRate: 200,
    spindleRpm: 15000, spindleDelay: 1,
    mistM7: false, floodM8: false
  }, overrides || {});
}

// Points every ~0.5 along the cutting moves (G1/G2/G3 in XY) at depth z,
// with G2 turning clockwise and G3 counter-clockwise.
function slotSamples(gcode, z) {
  let pos = { x: 0, y: 0 }, cz = null;
  const pts = [];
  for (const raw of gcode.split('\n')) {
    const line = raw.replace(/;.*$/, '').trim();
    if (!/^G[0123]\b/.test(line) || /^G53/.test(line)) continue;
    const zm = line.match(/Z(-?[\d.]+)/);
    if (zm) cz = parseFloat(zm[1]);
    const cutting = !/^G0\b/.test(line) && !(zm && /[XY]/.test(line)) && cz !== null && Math.abs(cz - z) < 1e-6;
    if (/^G[23]\b/.test(line)) {
      const a = parseArc(line), cw = /^G2\b/.test(line);
      const cx = pos.x + a.i, cy = pos.y + a.j, r = Math.hypot(a.i, a.j);
      const s0 = Math.atan2(pos.y - cy, pos.x - cx);
      let sweep = Math.atan2(a.endY - cy, a.endX - cx) - s0;
      if (cw) { if (sweep >= -1e-9) sweep -= 2 * Math.PI; } else if (sweep <= 1e-9) sweep += 2 * Math.PI;
      const n = Math.max(2, Math.ceil(Math.abs(sweep) * r / 0.5));
      if (cutting) for (let k = 0; k <= n; k++) pts.push({ x: cx + r * Math.cos(s0 + sweep * k / n), y: cy + r * Math.sin(s0 + sweep * k / n) });
      pos = { x: a.endX, y: a.endY };
      continue;
    }
    const next = parseXY(line, pos);
    if (cutting) {
      const n = Math.max(1, Math.ceil(Math.hypot(next.x - pos.x, next.y - pos.y) / 0.5));
      for (let k = 0; k <= n; k++) pts.push({ x: pos.x + (next.x - pos.x) * k / n, y: pos.y + (next.y - pos.y) * k / n });
    }
    pos = next;
  }
  return pts;
}

// Distance from p to a segment, and to an arc of radius r about the origin
// from a0 to a1 (radians, a1 > a0).
function distToSegment(p, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / L)) : 0;
  return Math.hypot(p.x - ax - t * dx, p.y - ay - t * dy);
}
function distToArc(p, r, a0, a1) {
  let a = Math.atan2(p.y, p.x);
  while (a < a0) a += 2 * Math.PI;
  while (a > a0 + 2 * Math.PI) a -= 2 * Math.PI;
  if (a <= a1) return Math.abs(Math.hypot(p.x, p.y) - r);
  return Math.min(Math.hypot(p.x - r * Math.cos(a0), p.y - r * Math.sin(a0)),
                  Math.hypot(p.x - r * Math.cos(a1), p.y - r * Math.sin(a1)));
}

test('straight slot: inner and outer paths sit a bit radius inside / outside the slot edge', () => {
  const g = makeQuickCutGenerator(false);
  // 60 long, 10 wide at 30°: centre line ±25 along the angle.
  const t = Math.PI / 6, ex = 25 * Math.cos(t), ey = 25 * Math.sin(t);
  for (const [cutType, d] of [['inner', 2], ['outer', 8]]) {
    const pts = slotSamples(g.generateSlotProgram(slotBase({ angleDeg: 30, cutType })), -6);
    assert.ok(pts.length > 100, cutType);
    for (const p of pts) {
      const dist = distToSegment(p, -ex, -ey, ex, ey);
      assert.ok(Math.abs(dist - d) < 0.002, `${cutType}: ${dist} at ${p.x},${p.y}`);
    }
  }
  assert.ok(maxArcRadiusDelta(g.generateSlotProgram(slotBase({ angleDeg: 30 }))) < GRBL_ARC_TOLERANCE_MM);
});

test('arc slot: radius/sweep and chord/rise describe the same slot', () => {
  const g = makeQuickCutGenerator(false);
  // Chord 80, rise 20: R = (1600 + 400) / 40 = 50, sweep = 4·atan(0.5).
  const sweep = 4 * Math.atan(0.5) * 180 / Math.PI;
  const viaChord = g.generateSlotProgram(slotBase({ slotType: 'arc', arcMode: 'chord', chord: 80, rise: 20, bulgeAngleDeg: 90 }));
  const viaRadius = g.generateSlotProgram(slotBase({ slotType: 'arc', radius: 50, startAngleDeg: 90 - sweep / 2, sweepDeg: sweep }));
  const body = (s) => s.split('\n').filter(l => /^G[0123] [XY]/.test(l)).join('\n');
  assert.equal(body(viaChord), body(viaRadius));
  assert.match(viaChord, /\(Arc: radius 50mm, from /);
});

test('arc slot: every path is a bit radius from the slot edge, inner arc cut with G2', () => {
  const g = makeQuickCutGenerator(false);
  const a0 = 30 * Math.PI / 180, a1 = 150 * Math.PI / 180;
  for (const [cutType, d] of [['inner', 2], ['outer', 8]]) {
    // origin 'shape-center' keeps the arc's centre at X0 Y0.
    const gcode = g.generateSlotProgram(slotBase({ slotType: 'arc', radius: 40, startAngleDeg: 30, sweepDeg: 120, cutType, origin: 'shape-center' }));
    assert.match(gcode, /^G2 /m);
    assert.ok(maxArcRadiusDelta(gcode) < GRBL_ARC_TOLERANCE_MM);
    const pts = slotSamples(gcode, -6);
    for (const p of pts) {
      const dist = distToArc(p, 40, a0, a1);
      assert.ok(Math.abs(dist - d) < 0.002, `${cutType}: ${dist} at ${p.x},${p.y}`);
    }
  }
  // A negative sweep is the same slot, clockwise from Start.
  const neg = g.generateSlotProgram(slotBase({ slotType: 'arc', radius: 40, startAngleDeg: 150, sweepDeg: -120, origin: 'shape-center' }));
  const pos = g.generateSlotProgram(slotBase({ slotType: 'arc', radius: 40, startAngleDeg: 30, sweepDeg: 120, origin: 'shape-center' }));
  const body = (s) => s.split('\n').filter(l => /^G[0123] [XY]/.test(l)).join('\n');
  assert.equal(body(neg), body(pos));
});

test('slot clearing stays inside the slot and reaches its edge', () => {
  const g = makeQuickCutGenerator(false);
  for (const extra of [{ angleDeg: 0 }, { slotType: 'arc', radius: 40, startAngleDeg: 30, sweepDeg: 120 }]) {
    const gcode = g.generateSlotProgram(slotBase(Object.assign({ cutType: 'clearing', width: 20, stepoverPct: 40, origin: 'shape-center' }, extra)));
    const pts = slotSamples(gcode, -6);
    const dist = extra.slotType ? (p) => distToArc(p, 40, Math.PI / 6, 5 * Math.PI / 6) : (p) => distToSegment(p, -20, 0, 20, 0);
    const ds = pts.map(dist);
    // The bit (radius 3) never crosses the slot edge (half width 10)...
    assert.ok(Math.max(...ds) < 7 + 0.002, JSON.stringify(extra));
    // ...the outer ring touches it, and the centre line is cut.
    assert.ok(Math.max(...ds) > 7 - 0.002 && Math.min(...ds) < 0.002, JSON.stringify(extra));
    // No ring is more than a stepover (2.4) from the next.
    const sorted = [...new Set(ds.map(v => Math.round(v * 1000) / 1000))].sort((a, b) => a - b);
    for (let k = 1; k < sorted.length; k++) assert.ok(sorted[k] - sorted[k - 1] <= 2.4 + 0.002, `gap ${sorted[k - 1]} → ${sorted[k]}`);
  }
});

test('slot centre line: alternate direction each depth pass, slot is the bit width', () => {
  const g = makeQuickCutGenerator(false);
  // Overall length 60 with a 6 mm bit: the centre line runs ±27.
  const gcode = g.generateSlotProgram(slotBase({ cutType: 'center', depth: 9 }));
  const cuts = gcode.split('\n').filter(l => /^G1 X/.test(l) && !/ Z/.test(l));
  assert.deepEqual(cuts.map(l => l.split(' ')[1]), ['X27.00000', 'X-27.00000', 'X27.00000']);
  assert.match(gcode, /Width: 6mm \[the bit\]/);
  const arc = g.generateSlotProgram(slotBase({ cutType: 'center', slotType: 'arc', radius: 40, startAngleDeg: 0, sweepDeg: 90 }));
  assert.deepEqual(arc.split('\n').filter(l => /^G[23] /.test(l) && !/ Z/.test(l)).map(l => l.slice(0, 2)), ['G3', 'G2']);
});

test('slot origins: end centres, the arc centre and box corners', () => {
  const g = makeQuickCutGenerator(false);
  const first = (gcode) => { const m = gcode.match(/^G0 X(-?[\d.]+) Y(-?[\d.]+)/m); return [parseFloat(m[1]), parseFloat(m[2])]; };
  const near = (a, b) => Math.abs(a[0] - b[0]) < 0.002 && Math.abs(a[1] - b[1]) < 0.002;
  // Straight, origin at the first end centre: centre line runs 0..54 on X.
  const s = slotBase({ cutType: 'center', origin: 'corner:1' });
  assert.ok(near(first(g.generateSlotProgram(s)), [0, 0]), String(first(g.generateSlotProgram(s))));
  assert.ok(near(first(g.generateSlotProgram(Object.assign({}, s, { origin: 'corner:2' }))), [-54, 0]));
  // Front-left: a centre-line cut is the bit's width (6), so the slot box is
  // 56 × 6 and the centre line starts at 3, 3.
  assert.ok(near(first(g.generateSlotProgram(Object.assign({}, s, { origin: 'front-left' }))), [3, 3]));
  // With an inset, the box corner sits that far in from X0 Y0.
  assert.ok(near(first(g.generateSlotProgram(Object.assign({}, s, { origin: 'front-left', inset: 7 }))), [10, 10]));
  // Arc slot, origin at the arc's centre: the path starts at radius 40 from 0,0.
  const a = g.generateSlotProgram(slotBase({ cutType: 'center', slotType: 'arc', radius: 40, startAngleDeg: 0, sweepDeg: 90, origin: 'shape-center' }));
  assert.ok(near(first(a), [40, 0]));
});

test('slot holding tabs, patterns and warnings', () => {
  const g = makeQuickCutGenerator(false);
  const tabbed = g.generateSlotProgram(slotBase({ cutType: 'outer', depth: 9, tabs: { count: 2, width: 4, height: 2 } }));
  assert.match(tabbed, /; Tab/);
  const lifts = tabbed.split('\n').filter(l => /^G1 Z-7\.000.*; Tab/.test(l));
  assert.ok(lifts.length >= 2, tabbed);
  const pat = g.generateSlotProgram(slotBase({ pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 80, yDist: 0 } }));
  assert.equal((pat.match(/\(Instance /g) || []).length, 3);
  for (const [extra, re] of [
    [{ width: 6, cutType: 'inner' }, /no wider than the bit/],
    [{ slotType: 'arc', radius: 4, startAngleDeg: 0, sweepDeg: 90 }, /as wide as its radius/],
    [{ slotType: 'arc', radius: 20, startAngleDeg: 0, sweepDeg: 340 }, /ends would overlap/],
    [{ slotType: 'arc', radius: 20, sweepDeg: 0 }, /missing or zero/]
  ]) {
    const out = g.generateSlotProgram(slotBase(extra));
    assert.match(out, re);
    assert.doesNotMatch(out, /^G1 /m);
  }
  // Imperial units in the header.
  assert.match(makeQuickCutGenerator(true).generateSlotProgram(slotBase({ length: 2, width: 0.5, bitDiameter: 0.25, depth: 0.25, depthOfCut: 0.125 })), /length 2inch/);
});

test('arc slots: a Path Direction pattern of radius 0 makes a ring about the arc centre', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateSlotProgram(slotBase({ cutType: 'center', slotType: 'arc', radius: 40, startAngleDeg: 0, sweepDeg: 90, origin: 'shape-center',
    pattern: { enabled: true, style: 'circular-follow', count: 4, radius: 0, startAngle: 0, totalAngle: 360 } }));
  const pts = slotSamples(gcode, -6);
  assert.ok(pts.length > 100);
  for (const p of pts) assert.ok(Math.abs(Math.hypot(p.x, p.y) - 40) < 0.002, `${p.x},${p.y}`);
  // Every quarter of the ring is cut.
  const quads = new Set(pts.map(p => Math.floor(((Math.atan2(p.y, p.x) + 2 * Math.PI) % (2 * Math.PI)) / (Math.PI / 2 + 1e-9))));
  assert.equal(quads.size, 4);
});

test('negative inset moves the cut outward past a corner or edge origin', () => {
  const g = makeQuickCutGenerator(false);
  const firstXY = (gcode) => { const m = gcode.match(/^G0 X(-?[\d.]+) Y(-?[\d.]+)/m); return [parseFloat(m[1]), parseFloat(m[2])]; };
  const base = baseParams({ origin: 'front-left' });
  const a = firstXY(g.generateRectangleProgram(base));
  const b = firstXY(g.generateRectangleProgram(Object.assign({}, base, { inset: -5 })));
  assert.ok(Math.abs(b[0] - (a[0] - 5)) < 1e-6 && Math.abs(b[1] - (a[1] - 5)) < 1e-6, `${a} vs ${b}`);
  assert.match(g.generateRectangleProgram(Object.assign({}, base, { inset: -5 })), /Origin: front-left, inset -5mm/);
  // Still ignored at the center.
  assert.equal(g.generateRectangleProgram(Object.assign({}, base, { origin: 'center', inset: -5 })),
               g.generateRectangleProgram(Object.assign({}, base, { origin: 'center' })));
});

test('slot recipe: rounding a stock corner with a centre line and a negative inset', () => {
  const g = makeQuickCutGenerator(false);
  // 10 mm round, 6 mm bit: Radius 13, Sweep 90, inset -6, zeroed on the corner.
  const R = 10, tr = 3;
  for (const [origin, start, sx, sy] of [['front-left', 180, 1, 1], ['front-right', 270, -1, 1], ['back-right', 0, -1, -1], ['back-left', 90, 1, -1]]) {
    const gcode = g.generateSlotProgram(slotBase({ slotType: 'arc', radius: R + tr, startAngleDeg: start, sweepDeg: 90,
      cutType: 'center', origin, inset: -2 * tr, depth: 3, depthOfCut: 3 }));
    const pts = slotSamples(gcode, -3);
    assert.ok(pts.length > 20, origin);
    const cx = sx * R, cy = sy * R;   // the rounded edge's centre, R in from both stock edges
    for (const p of pts) assert.ok(Math.abs(Math.hypot(p.x - cx, p.y - cy) - (R + tr)) < 0.002, `${origin}: ${p.x},${p.y}`);
    // The ends sit a bit radius outside the two stock edges (x = 0 and y = 0), level with the tangent points.
    const ends = [pts[0], pts[pts.length - 1]];
    const onX = ends.find(p => Math.abs(p.x + sx * tr) < 0.002), onY = ends.find(p => Math.abs(p.y + sy * tr) < 0.002);
    assert.ok(onX && Math.abs(onX.y - cy) < 0.002 && onY && Math.abs(onY.x - cx) < 0.002, `${origin}: ${JSON.stringify(ends)}`);
  }
});

// --- Grid (straight Slot lines) ------------------------------------------

const gridSlot = (overrides) => Object.assign({
  slotType: 'straight', length: 10, width: 6, angleDeg: 33, cutType: 'center', origin: 'center', bitDiameter: 6,
  depth: 2, depthOfCut: 2, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1,
  pattern: { enabled: true, style: 'grid', xCount: 4, yCount: 3, xDist: 20, yDist: 30 }
}, overrides || {});
const gridLines = (gcode) => {
  const out = [];
  let pos = { x: 0, y: 0 };
  for (const line of gcode.split('\n')) {
    if (/^G0 X/.test(line)) pos = parseXY(line, pos);
    else if (/^G1 X/.test(line)) { const end = parseXY(line, pos); if (!/ Z/.test(line)) out.push([pos.x, pos.y, end.x, end.y]); pos = end; }
  }
  return out;
};

test('grid: rows span the columns and columns span the rows', () => {
  const g = makeQuickCutGenerator(false);
  const pts = g.computePatternPositions({ enabled: true, style: 'grid', xCount: 4, yCount: 3, xDist: 20, yDist: 30 });
  assert.equal(pts.length, 7);
  assert.deepEqual(pts.slice(0, 3).map(p => [p.x, p.y, p.rotDeg, p.span]), [[30, 0, 0, 60], [30, 30, 0, 60], [30, 60, 0, 60]]);
  assert.deepEqual(pts.slice(3).map(p => [p.x, p.y, p.rotDeg, p.span]), [[0, 30, 90, 60], [20, 30, 90, 60], [40, 30, 90, 60], [60, 30, 90, 60]]);
});

test('grid centre lines meet at the outer lines, ignoring the slot length and angle', () => {
  const g = makeQuickCutGenerator(false);
  const lines = gridLines(g.generateSlotProgram(gridSlot({ origin: 'front-left' })));
  const tr = 3;
  const rows = lines.filter(l => Math.abs(l[1] - l[3]) < 1e-6), cols = lines.filter(l => Math.abs(l[0] - l[2]) < 1e-6);
  assert.equal(rows.length, 3); assert.equal(cols.length, 4);
  rows.forEach(l => assert.deepEqual([Math.min(l[0], l[2]), Math.max(l[0], l[2])], [tr, tr + 60]));
  cols.forEach(l => assert.deepEqual([Math.min(l[1], l[3]), Math.max(l[1], l[3])], [tr, tr + 60]));
  assert.deepEqual(rows.map(l => l[1]), [tr, tr + 30, tr + 60]);
  assert.deepEqual(cols.map(l => l[0]), [tr, tr + 20, tr + 40, tr + 60]);
});

test('grid extent, a single column, and the header', () => {
  const g = makeQuickCutGenerator(false);
  assert.deepEqual(g.computePatternPositions({ enabled: true, style: 'grid', xCount: 4, yCount: 3, xDist: 60, yDist: 60, spacing: 'extent' }),
    g.computePatternPositions({ enabled: true, style: 'grid', xCount: 4, yCount: 3, xDist: 20, yDist: 30 }));
  const one = g.computePatternPositions({ enabled: true, style: 'grid', xCount: 1, yCount: 3, xDist: 20, yDist: 30 });
  assert.deepEqual(one.map(p => [p.x, p.y, p.rotDeg, p.span]), [[0, 30, 90, 60]]);
  const gcode = g.generateSlotProgram(gridSlot());
  assert.match(gcode, /Grid 4x3 lines/);
  assert.match(gcode, /straight grid lines/);
});

test('grid angle turns every line with the grid', () => {
  const g = makeQuickCutGenerator(false);
  const pts = g.computePatternPositions({ enabled: true, style: 'grid', xCount: 2, yCount: 2, xDist: 10, yDist: 10, angle: 30 });
  assert.deepEqual(pts.map(p => p.rotDeg), [30, 30, 120, 120]);
  const lines = gridLines(g.generateSlotProgram(gridSlot({ pattern: { enabled: true, style: 'grid', xCount: 2, yCount: 2, xDist: 10, yDist: 10, angle: 30 } })));
  lines.forEach(l => {
    const a = ((Math.atan2(l[3] - l[1], l[2] - l[0]) * 180 / Math.PI) % 180 + 180) % 180;
    assert.ok([30, 120].some(t => Math.abs(a - t) < 1e-3), `line at ${a} deg`);
    assert.ok(Math.abs(Math.hypot(l[2] - l[0], l[3] - l[1]) - 10) < 1e-3);
  });
});

test('slot header notes its holding tabs like the other shapes', () => {
  const g = makeQuickCutGenerator(false);
  const base = { bitDiameter: 6, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, depth: 6, depthOfCut: 2,
    origin: 'center', slotType: 'straight', length: 60, width: 12, tabs: { count: 4, width: 8, height: 2 } };
  const header = (p) => g.generateSlotProgram(Object.assign({}, base, p)).split('\n').filter(l => /^\((Tabs|WARNING)/.test(l));
  assert.deepEqual(header({ cutType: 'outer' }), ['(Tabs: 4 x 8mm wide, 2mm high)']);
  assert.deepEqual(header({ cutType: 'inner', slotType: 'arc', radius: 40, startAngleDeg: 0, sweepDeg: 90, width: 20 }), ['(Tabs: 4 x 8mm wide, 2mm high)']);
  assert.deepEqual(header({ cutType: 'center' }), []);
  assert.deepEqual(header({ cutType: 'clearing' }), []);
  assert.deepEqual(header({ cutType: 'outer', tabs: null }), []);
  assert.deepEqual(header({ cutType: 'outer', length: 30, tabs: { count: 20, width: 8, height: 2 } }),
    ['(Tabs: 20 x 8mm wide, 2mm high)', '(WARNING: only 6 of 20 tabs fit; using 6)']);
});

test('an Inner cut no more than two bits across has no tabs: nothing is left to hold', () => {
  const g = makeQuickCutGenerator(false);
  const common = { bitDiameter: 6, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, depth: 6, depthOfCut: 2,
    origin: 'center', cutType: 'inner', tabs: { count: 4, width: 4, height: 2 } };
  const tabbed = (prog) => /\(Tabs:/.test(prog);
  const slot = (p) => g.generateSlotProgram(Object.assign({ slotType: 'straight', length: 60 }, common, p));
  assert.equal(tabbed(slot({ width: 12 })), false);
  assert.equal(tabbed(slot({ width: 12.5 })), true);
  assert.equal(tabbed(slot({ width: 12, cutType: 'outer' })), true);
  const circle = (d) => g.generateCircleProgram(Object.assign({ diameter: d }, common));
  assert.equal(tabbed(circle(10)), false);
  assert.equal(tabbed(circle(30)), true);
  const rect = (w, h) => g.generateRectangleProgram(Object.assign({ width: w, height: h, kind: 'rectangle' }, common));
  assert.equal(tabbed(rect(60, 11)), false);
  assert.equal(tabbed(rect(60, 30)), true);
  assert.equal(g.innerLeavesNoSlug({ cutType: 'inner', bitDiameter: 6, kind: 'polygon', sides: 6, diameter: 10 }), false);
});

test('a tab the full-depth passes cut through is dropped, with a warning', () => {
  const g = makeQuickCutGenerator(false);
  const base = { bitDiameter: 6.35, feedRate: 1000, plungeFeedRate: 300, spindleRpm: 18000, spindleDelay: 0, depth: 6, depthOfCut: 2,
    origin: 'center', tabs: { count: 4, width: 6, height: 2 } };
  const notes = (p) => g.generatePolygonProgram(Object.assign({}, base, p)).split('\n').filter(l => /^\(WARNING: (only|tabs)/.test(l));
  const star = (D, d, cutType) => notes({ kind: 'star', sides: 6, diameter: D, radius: D / 2, innerDiameter: d, startAngleDeg: 90, cornerRadius: 0, cutType });
  // A small star: its edges are too short for a tab, so they land on its
  // points (touching only the tip) and inner corners (cut through by the
  // passes along the next edges).
  assert.deepEqual(star(40, 16, 'outer'), ['(WARNING: tabs too wide for this path; no tabs cut)']);
  assert.deepEqual(star(120, 50, 'outer'), []);
  // Inside its narrow arms, both walls' passes clear what a tab would hold.
  assert.deepEqual(star(40, 16, 'inner'), ['(WARNING: tabs too wide for this path; no tabs cut)']);
  // Open corners keep their tabs, even where they land on a corner: a
  // small hexagon, a small rectangle.
  assert.deepEqual(notes({ kind: 'polygon', sides: 6, diameter: 30, radius: 15, startAngleDeg: 0, cornerRadius: 0, cutType: 'inner' }), []);
  assert.deepEqual(g.generateRectangleProgram(Object.assign({}, base, { kind: 'rectangle', width: 20, height: 14, cornerRadius: 0, cutType: 'inner' }))
    .split('\n').filter(l => /^\(WARNING: (only|tabs)/.test(l)), ['(WARNING: only 3 of 4 tabs fit; using 3)']);
});

test('grid center lines go back and forth: each starts where the last one finished', () => {
  const g = makeQuickCutGenerator(false);
  for (const passes of [1, 2, 3]) {
    const gcode = g.generateSlotProgram(gridSlot({ origin: 'front-left', depth: 2 * passes, depthOfCut: 2,
      pattern: { enabled: true, style: 'grid', xCount: 4, yCount: 3, xDist: 20, yDist: 30 } }));
    let pos = null, prevEnd = null, lineStart = null, hop = [];
    for (const line of gcode.split('\n')) {
      if (/^\(Instance/.test(line)) { if (pos) prevEnd = pos; lineStart = null; continue; }
      const m = line.match(/^(G[01]) X(-?[\d.]+) Y(-?[\d.]+)/);
      if (!m) continue;
      pos = { x: +m[2], y: +m[3] };
      if (m[1] === 'G0' && !lineStart) { lineStart = pos; if (prevEnd) hop.push(Math.hypot(pos.x - prevEnd.x, pos.y - prevEnd.y)); }
    }
    // Within rows (30 apart) and within columns (20 apart) the hop is one
    // spacing; only the row-to-column change can be longer.
    assert.equal(hop.length, 6);
    assert.ok(hop.filter(h => h > 30 + 1e-6).length <= 1, `passes=${passes} hops=${hop.map(h => h.toFixed(1))}`);
  }
});

test('polygon header notes the size as entered across flats or as an edge length', () => {
  const g = makeQuickCutGenerator(false);
  const base = { sides: 6, cutType: 'outer', origin: 'center', bitDiameter: 6, depth: 3, depthOfCut: 3, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1 };
  const dia = (gc) => gc.split('\n').find(l => /^\(Diameter:/.test(l));
  assert.equal(dia(g.generatePolygonProgram(Object.assign({}, base, { diameter: 40 }))), '(Diameter: 40mm [circumscribed])');
  assert.equal(dia(g.generatePolygonProgram(Object.assign({}, base, { diameter: 40 / Math.cos(Math.PI / 6), sizeMode: 'flats', sizeValue: 40 }))),
    '(Diameter: 46.188mm [circumscribed; 40mm across flats])');
  assert.equal(dia(g.generatePolygonProgram(Object.assign({}, base, { diameter: 20 / Math.sin(Math.PI / 6), sizeMode: 'edge', sizeValue: 20 }))),
    '(Diameter: 40mm [circumscribed; 20mm edge length])');
  assert.equal(g.generatePolygonProgram(Object.assign({}, base, { diameter: 40, sizeMode: 'corners', sizeValue: 40 })),
    g.generatePolygonProgram(Object.assign({}, base, { diameter: 40 })));
});

test('slot straight tap points: corners and long-side middles put an edge of the cut on X0 Y0', () => {
  const gen = makeQuickCutGenerator(false).generateSlotProgram;
  const tr = 3, a = 30 * Math.PI / 180, ux = Math.cos(a), uy = Math.sin(a);
  // Center line, 60 long at 30°: the bit's path runs 27 each side of the
  // middle. corner:8 is the middle of the left long side, corner:7 the right.
  for (const [origin, across, along] of [['corner:8', -tr, 0], ['corner:7', tr, 0], ['corner:3', tr, 27], ['corner:5', -tr, -27]]) {
    const g = gen(slotBase({ cutType: 'center', angleDeg: 30, origin }));
    assert.match(g, new RegExp('Origin: corner ' + origin.split(':')[1]));
    const pts = slotSamples(g, -3);
    assert.ok(pts.length > 10);
    for (const pt of pts) {
      const ac = -uy * pt.x + ux * pt.y, al = ux * pt.x + uy * pt.y;
      assert.ok(Math.abs(ac - across) < 1e-3, `${origin}: ${ac} across`);
      assert.ok(al >= along - 27 - 1e-3 && al <= along + 27 + 1e-3, `${origin}: ${al} along`);
    }
  }
  // The end centres keep their numbers.
  const end = slotSamples(gen(slotBase({ cutType: 'center', angleDeg: 30, origin: 'corner:1' })), -3);
  assert.ok(end.some(pt => Math.hypot(pt.x, pt.y) < 1e-3));
});

test('rectangle edge middles (corner:5-8) set the origin at any Start Angle', () => {
  const gen = makeQuickCutGenerator(false);
  const base = { width: 40, height: 20, cornerRadius: 0, cutType: 'outer', startAngleDeg: 30,
    bitDiameter: 6, feedRate: 800, plungeFeedRate: 200, depth: 3, depthOfCut: 3, spindleRpm: 15000, spindleDelay: 1 };
  const a = 30 * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  // corner:5 is the middle of the front edge, (0, -10) before turning.
  for (const [origin, lx, ly] of [['corner:5', 0, -10], ['corner:6', 20, 0], ['corner:7', 0, 10], ['corner:8', -20, 0]]) {
    const off = gen.shapeOriginOffset('rectangle', Object.assign({}, base, { origin }));
    // X0 Y0 sits at that point of the rectangle, relative to its centre.
    assert.ok(Math.abs(off.x - (lx * c - ly * s)) < 1e-9 && Math.abs(off.y - (lx * s + ly * c)) < 1e-9, `${origin}: ${off.x}, ${off.y}`);
    assert.match(gen.generateRectangleProgram(Object.assign({}, base, { origin })), new RegExp('Origin: corner ' + origin.split(':')[1]));
  }
});

test('inset X and Y apart: X from a left / right origin, Y from front / back', () => {
  const gen = makeQuickCutGenerator(false);
  const base = { width: 40, height: 20, cutType: 'outer', bitDiameter: 6, feedRate: 800, plungeFeedRate: 200,
    depth: 3, depthOfCut: 3, spindleRpm: 15000, spindleDelay: 1 };
  // Front-left: the rectangle's front-left corner moves to (+10, +4).
  const off = gen.shapeOriginOffset('rectangle', Object.assign({}, base, { origin: 'front-left', inset: { x: 10, y: 4 } }));
  assert.ok(Math.abs(off.x - (-20 - 10)) < 1e-9 && Math.abs(off.y - (-10 - 4)) < 1e-9, `${off.x}, ${off.y}`);
  assert.match(gen.generateRectangleProgram(Object.assign({}, base, { origin: 'front-left', inset: { x: 10, y: 4 } })),
    /Origin: front-left, inset X 10mm, Y 4mm/);
  // An edge uses only its own axis: front-center ignores X.
  assert.match(gen.generateRectangleProgram(Object.assign({}, base, { origin: 'front-center', inset: { x: 10, y: 4 } })),
    /Origin: front-center, inset Y 4mm\)/);
  assert.doesNotMatch(gen.generateRectangleProgram(Object.assign({}, base, { origin: 'left-center', inset: { x: 0, y: 4 } })), /inset/);
  // Equal parts cut the same as one number.
  const strip = (g) => g.split('\n').filter(l => !/^\(Origin/.test(l)).join('\n');
  assert.equal(strip(gen.generateCircleProgram(Object.assign({}, base, { diameter: 30, origin: 'back-right', inset: { x: 5, y: 5 } }))),
               strip(gen.generateCircleProgram(Object.assign({}, base, { diameter: 30, origin: 'back-right', inset: 5 }))));
});

test('planer wasteboard lifts to machine safe Z before crossing to another area around a keepout', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const base = {
    mode: 'wasteboard', width: 800, height: 800, origin: 'front-left', pattern: 'zigzagY', stepoverPct: 40,
    depth: 1, depthOfCut: 0.5, bitDiameter: 6, feedRate: 2000, plungeFeedRate: 500,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false, safeZHeightMm: -5
  };
  // A zone in the middle splits passes in two, so the areas are cut one by one.
  const lines = gen(Object.assign({}, base, { keepouts: [{ name: 'ncSender', minX: 300, minY: 300, maxX: 500, maxY: 500 }] })).split('\n');
  assert.ok(lines.some(l => /^\(Surfacing 4 areas around the keepout\)$/.test(l)));
  const approaches = lines.map((l, i) => i).filter(i => /^G0 X/.test(lines[i]));
  assert.ok(approaches.length >= 6, `${approaches.length} area approaches`);
  // Every XY move to an area comes right after a machine-coordinate lift:
  // the startup's for the first, a G53 retract for the rest.
  approaches.forEach(i => {
    let j = i - 1;
    while (j > 0 && !/^G\S*.* Z/.test(lines[j])) j--;
    assert.match(lines[j], /^G53 G0 Z-5\.000/, `last Z move before line ${i} (${lines[i]}): ${lines[j]}`);
  });
  // Without a zone nothing changes: one area, no extra retracts.
  const plain = gen(base);
  assert.equal((plain.match(/^G53 G0 Z/gm) || []).length, 2);
});

test('slot: an outer arc cut whose path reaches the centre is refused, not emitted', () => {
  const g = makeQuickCutGenerator(false);
  const params = slotBase({ slotType: 'arc', radius: 9, startAngleDeg: 0, sweepDeg: 90, width: 10, bitDiameter: 10, cutType: 'outer' });
  const problem = g.slotProblem(params, g.slotCenterline(params), params.width / 2);
  assert.match(problem, /Outer cut.*as wide as its radius/);
  const gcode = g.generateSlotProgram(params);
  assert.match(gcode, /nothing to cut/);
  assert.ok(!/^G[23] /m.test(gcode), 'no arcs emitted');
  // The same slot inner, or outer with a small enough bit, is fine.
  assert.equal(g.slotProblem(Object.assign({}, params, { cutType: 'inner' }), g.slotCenterline(params), 5), null);
  assert.equal(g.slotProblem(Object.assign({}, params, { bitDiameter: 6 }), g.slotCenterline(params), 5), null);
});

test('comments never nest brackets, which grblHAL can reject until a reset', () => {
  const g = makeQuickCutGenerator(false);
  const programs = [
    g.generateSlotProgram(slotBase({ slotType: 'arc', radius: 10, startAngleDeg: 0, sweepDeg: 350, width: 8 })),
    g.generateSlotProgram(slotBase({ slotType: 'arc', radius: 9, startAngleDeg: 0, sweepDeg: 90, width: 10, bitDiameter: 10, cutType: 'outer' })),
    g.generateRectangleProgram({ width: 50, height: 30, cornerRadius: 0, cutType: 'outer', origin: 'corner:9', bitDiameter: 6, depth: 3, depthOfCut: 1,
      feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1,
      pattern: { enabled: true, style: 'circular-follow', count: 3, radius: 40, startAngle: 0 } })
  ];
  programs.forEach(p => p.split('\n').forEach(l => {
    const code = l.replace(/;.*$/, '');
    assert.ok(!/\([^)]*\(/.test(code) && !/\)[^(]*\)/.test(code), `nested brackets: ${l}`);
  }));
});

test('planer wasteboard surfaces the travel where the machine has it, negative coordinates included', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const base = {
    mode: 'wasteboard', width: 812, height: 1230, origin: 'front-left', pattern: 'zigzagY', stepoverPct: 40,
    depth: 0.5, depthOfCut: 0.5, bitDiameter: 6, feedRate: 2000, plungeFeedRate: 500,
    spindleRpm: 15000, spindleDelay: 1, mistM7: false, floodM8: false
  };
  // Travel at 0…812 (homing sets the origin at the front-left) cuts exactly as before.
  assert.equal(gen(Object.assign({}, base, { travelMin: { x: 0, y: 0 } })), gen(base));
  // A machine whose coordinates run negative: X -812…0, Y -1230…0.
  const neg = gen(Object.assign({}, base, { travelMin: { x: -812, y: -1230 } }));
  assert.match(neg, /^\(Set G54 X0\/Y0 at the front-left corner of the machine travel \[machine X -812, Y -1230\]/m);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  neg.split('\n').forEach(l => {
    if (/^G53/.test(l) || /^\(/.test(l)) return;
    const x = /X(-?[\d.]+)/.exec(l), y = /Y(-?[\d.]+)/.exec(l);
    if (x) { minX = Math.min(minX, +x[1]); maxX = Math.max(maxX, +x[1]); }
    if (y) { minY = Math.min(minY, +y[1]); maxY = Math.max(maxY, +y[1]); }
  });
  // G54 zero on that corner: the program runs 0…812 × 0…1230 like any other machine.
  assert.deepEqual([minX, maxX, minY, maxY], [3, 809, 3, 1227]);
  // Its keepout zone, also negative, is now left out.
  const zone = { name: 'ncSender', minX: -122, minY: -530, maxX: 0, maxY: 0 };
  const withZone = gen(Object.assign({}, base, { travelMin: { x: -812, y: -1230 }, keepouts: [zone] }));
  assert.match(withZone, /^\(Keepout zone left out: ncSender\)\n\(  machine X -122-0, Y -530-0mm\)$/m);
  assert.ok(!/not avoided/.test(withZone));
});

test('slot: an outer arc cut whose ends would meet around the gap is refused', () => {
  const g = makeQuickCutGenerator(false);
  // Radius 30, width 10, 10 mm bit: the slot's ends are 15 mm apart at 331°,
  // the outer path's ends need 20 mm.
  const params = slotBase({ slotType: 'arc', radius: 30, startAngleDeg: 0, sweepDeg: 331, width: 10, bitDiameter: 10, cutType: 'outer' });
  assert.match(g.slotProblem(params, g.slotCenterline(params), 5), /ends would overlap.*and bit/);
  assert.ok(!/^G[23] /m.test(g.generateSlotProgram(params)), 'no arcs emitted');
  // Inner, or a shorter sweep, is fine.
  assert.equal(g.slotProblem(Object.assign({}, params, { cutType: 'inner' }), g.slotCenterline(params), 5), null);
  const short = Object.assign({}, params, { sweepDeg: 300 });
  assert.equal(g.slotProblem(short, g.slotCenterline(short), 5), null);
});

// The bit centres a program visits at full depth, from its G1 moves.
function fullDepthPoints(gcode, depth) {
  const pts = []; let x = 0, y = 0, z = 0;
  gcode.split('\n').forEach(l => {
    if (/^G53/.test(l) || !/^G[0-3]\b/.test(l)) return;
    const mx = /X(-?[\d.]+)/.exec(l), my = /Y(-?[\d.]+)/.exec(l), mz = /Z(-?[\d.]+)/.exec(l);
    if (mx) x = +mx[1]; if (my) y = +my[1]; if (mz) z = +mz[1];
    if (/^G1\b/.test(l) && Math.abs(z + depth) < 1e-6) pts.push({ x, y });
  });
  return pts;
}
function nearestTo(pts, p) { return Math.min(...pts.map(q => Math.hypot(q.x - p.x, q.y - p.y))); }

test('dog-bone corners: the bit reaches each inside corner of a rectangle', () => {
  const g = makeQuickCutGenerator(false);
  const base = { width: 60, height: 40, cornerRadius: 0, cutType: 'inner', origin: 'center', bitDiameter: 6, depth: 6, depthOfCut: 3,
    feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1 };
  const off = g.generateRectangleProgram(base);
  const on = g.generateRectangleProgram(Object.assign({}, base, { cornerRelief: 'dogbone' }));
  assert.match(on, /^\(Corner Radius: 0mm, dog-bone corners\)$/m);
  const corners = [[-30, -20], [30, -20], [30, 20], [-30, 20]].map(([x, y]) => ({ x, y }));
  // Without them the bit stops r·√2 from a corner; with them, exactly r.
  corners.forEach(c => {
    assert.ok(Math.abs(nearestTo(fullDepthPoints(off, 6), c) - 3 * Math.SQRT2) < 1e-3);
    assert.ok(Math.abs(nearestTo(fullDepthPoints(on, 6), c) - 3) < 1e-3, JSON.stringify(c));
  });
  // Turned, with holding tabs: still every corner.
  const turned = Object.assign({}, base, { cornerRelief: 'dogbone', startAngleDeg: 30, tabs: { count: 4, width: 6, height: 2 } });
  const t = (x, y) => { const a = Math.PI / 6; return { x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) }; };
  const tp = fullDepthPoints(g.generateRectangleProgram(turned), 6);
  [[-30, -20], [30, -20], [30, 20], [-30, 20]].forEach(([x, y]) => assert.ok(Math.abs(nearestTo(tp, t(x, y)) - 3) < 1e-3));
  // A clearing's last lap gets them too.
  const cp = fullDepthPoints(g.generateRectangleProgram(Object.assign({}, base, { cornerRelief: 'dogbone', cutType: 'clearing' })), 6);
  corners.forEach(c => assert.ok(Math.abs(nearestTo(cp, c) - 3) < 1e-3));
});

test('dog-bone corners on polygons, and to a typed corner radius smaller than the bit', () => {
  const g = makeQuickCutGenerator(false);
  const base = { diameter: 50, cornerRadius: 0, cutType: 'inner', origin: 'shape-center', bitDiameter: 6, depth: 6, depthOfCut: 3,
    feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, cornerRelief: 'dogbone' };
  for (const sides of [3, 6]) for (const cutType of ['inner', 'clearing']) {
    const pts = fullDepthPoints(g.generatePolygonProgram(Object.assign({}, base, { sides, cutType })), 6);
    g.polygonCorners(Object.assign({}, base, { sides }))(0).forEach(v => assert.ok(Math.abs(nearestTo(pts, v) - 3) < 1e-3, `${sides} ${cutType}`));
  }
  // Corner Radius 1 with a 3 mm bit radius: the bit's edge stops on the
  // 1 mm fillet, (r - rc)(1/sin(half) - 1) short of the sharp corner's reach.
  const rect = { width: 60, height: 40, cornerRadius: 1, cutType: 'inner', origin: 'center', bitDiameter: 6, depth: 6, depthOfCut: 3,
    feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, cornerRelief: 'dogbone' };
  const d = nearestTo(fullDepthPoints(g.generateRectangleProgram(rect), 6), { x: 30, y: 20 });
  assert.ok(Math.abs(d - (3 + 1 * (Math.SQRT2 - 1))) < 1e-3, String(d));
});

test('corner relief changes nothing on outer cuts, when off, or when the corner radius covers the bit', () => {
  const g = makeQuickCutGenerator(false);
  const base = { width: 60, height: 40, cornerRadius: 0, cutType: 'outer', origin: 'center', bitDiameter: 6, depth: 6, depthOfCut: 3,
    feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1 };
  assert.equal(g.generateRectangleProgram(Object.assign({}, base, { cornerRelief: 'dogbone' })), g.generateRectangleProgram(base));
  const inner = Object.assign({}, base, { cutType: 'inner' });
  assert.equal(g.generateRectangleProgram(Object.assign({}, inner, { cornerRelief: 'none' })), g.generateRectangleProgram(inner));
  const round = Object.assign({}, inner, { cornerRadius: 3 });
  assert.equal(g.generateRectangleProgram(Object.assign({}, round, { cornerRelief: 'dogbone' })), g.generateRectangleProgram(round));
});

test('T-bone corners: the bit runs on along the longer edge until it reaches the corner', () => {
  const g = makeQuickCutGenerator(false);
  const base = { width: 60, height: 40, cornerRadius: 0, cutType: 'inner', origin: 'center', bitDiameter: 6, depth: 6, depthOfCut: 3,
    feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, cornerRelief: 'tbone' };
  const prog = g.generateRectangleProgram(base);
  assert.match(prog, /^\(Corner Radius: 0mm, T-bone corners\)$/m);
  const pts = fullDepthPoints(prog, 6);
  // Wider than tall: each tip is a bit radius in from the long (top or
  // bottom) edge, straight in line with the corner, so only the short end
  // walls are notched.
  [[30, 20, 30, 17], [-30, 20, -30, 17], [-30, -20, -30, -17], [30, -20, 30, -17]].forEach(([cx, cy, tx, ty]) => {
    assert.ok(Math.abs(nearestTo(pts, { x: cx, y: cy }) - 3) < 1e-3, `${cx},${cy}`);
    assert.ok(nearestTo(pts, { x: tx, y: ty }) < 1e-3, `tip ${tx},${ty}`);
  });
  // Taller than wide: along the Y edges instead.
  const tall = fullDepthPoints(g.generateRectangleProgram(Object.assign({}, base, { width: 40, height: 60 })), 6);
  assert.ok(nearestTo(tall, { x: 17, y: 30 }) < 1e-3);
  // T-bone Along picks the side whatever the size: Height on the wide one
  // notches the long walls, Width keeps the usual, and it turns with the
  // shape; a pocket's last lap too.
  const alongH = fullDepthPoints(g.generateRectangleProgram(Object.assign({}, base, { tboneAlong: 'height' })), 6);
  assert.ok(nearestTo(alongH, { x: 27, y: 20 }) < 1e-3);
  assert.ok(nearestTo(alongH, { x: 30, y: 17 }) > 1);
  assert.equal(g.generateRectangleProgram(Object.assign({}, base, { tboneAlong: 'width' })), prog);
  assert.equal(g.generateRectangleProgram(Object.assign({}, base, { tboneAlong: 'auto' })), prog);
  const turned = fullDepthPoints(g.generateRectangleProgram(Object.assign({}, base, { tboneAlong: 'height', startAngleDeg: 90 })), 6);
  assert.ok(nearestTo(turned, { x: -20, y: 27 }) < 1e-3);
  const pocket = fullDepthPoints(g.generateRectangleProgram(Object.assign({}, base, { tboneAlong: 'height', cutType: 'clearing' })), 6);
  assert.ok(nearestTo(pocket, { x: 27, y: 20 }) < 1e-3);
  // Polygons and clearings reach every corner too.
  for (const sides of [3, 6]) for (const cutType of ['inner', 'clearing']) {
    const p = { diameter: 50, sides, cornerRadius: 0, cutType, origin: 'shape-center', bitDiameter: 6, depth: 6, depthOfCut: 3,
      feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, cornerRelief: 'tbone' };
    const pp = fullDepthPoints(g.generatePolygonProgram(p), 6);
    g.polygonCorners(p)(0).forEach(v => assert.ok(Math.abs(nearestTo(pp, v) - 3) < 1e-3, `${sides} ${cutType}`));
  }
});

test('polygon T-bones pinwheel: every edge runs on past its end in the cut direction', () => {
  const g = makeQuickCutGenerator(false);
  for (const [sides, start] of [[3, 0], [4, 45], [6, 0], [8, 10]]) {
    const p = { diameter: 50, sides, startAngleDeg: start, cornerRadius: 0, cutType: 'inner', origin: 'shape-center', bitDiameter: 6,
      depth: 3, depthOfCut: 3, feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, cornerRelief: 'tbone' };
    const L = g.generatePolygonProgram(p).split('\n').filter(l => /^G[01] X/.test(l) && !/ Z/.test(l)).map(l => { const m = /X(-?[\d.]+) Y(-?[\d.]+)/.exec(l); return [+m[1], +m[2]]; });
    let bones = 0;
    for (let i = 2; i + 1 < L.length; i++) {
      // An out-and-back move: it returns to the corner it left.
      if (Math.hypot(L[i - 1][0] - L[i + 1][0], L[i - 1][1] - L[i + 1][1]) > 1e-4) continue;
      const out = [L[i][0] - L[i - 1][0], L[i][1] - L[i - 1][1]], edge = [L[i - 1][0] - L[i - 2][0], L[i - 1][1] - L[i - 2][1]];
      const cos = (out[0] * edge[0] + out[1] * edge[1]) / Math.hypot(...out) / Math.hypot(...edge);
      assert.ok(cos > 0.9999, `${sides} sides: corner ${i} goes off the incoming edge`);
      bones++;
    }
    assert.equal(bones, sides, `${sides} sides`);
  }
});

test('corner relief leaves holding tabs centred on each edge', () => {
  const g = makeQuickCutGenerator(false);
  const tabMids = (relief, extra, fn) => {
    const p = Object.assign({ cornerRadius: 0, cutType: 'inner', origin: 'shape-center', bitDiameter: 6, depth: 6, depthOfCut: 3,
      feedRate: 800, plungeFeedRate: 200, spindleRpm: 15000, spindleDelay: 1, cornerRelief: relief, tabs: { count: 3, width: 6, height: 2 } }, extra);
    let x = 0, y = 0, a = null; const mids = [];
    g[fn](p).split('\n').forEach(l => {
      const mx = /X(-?[\d.]+)/.exec(l), my = /Y(-?[\d.]+)/.exec(l);
      if (/; Tab/.test(l)) { a = [x, y]; return; }
      if (a && /^G1 Z/.test(l)) { mids.push([(a[0] + x) / 2, (a[1] + y) / 2]); a = null; }
      if (mx) x = +mx[1]; if (my) y = +my[1];
    });
    return mids.map(m => m.map(v => v.toFixed(3)).join(',')).join(' ');
  };
  for (const relief of ['dogbone', 'tbone']) {
    assert.equal(tabMids(relief, { sides: 3, diameter: 80 }, 'generatePolygonProgram'), tabMids('none', { sides: 3, diameter: 80 }, 'generatePolygonProgram'), relief);
    assert.equal(tabMids(relief, { sides: 6, diameter: 80 }, 'generatePolygonProgram'), tabMids('none', { sides: 6, diameter: 80 }, 'generatePolygonProgram'), relief);
  }
});

test('circular pattern header names an Inside / Outside Radius it was set by', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const params = (pattern) => baseParams({
    width: 6, height: 6, cornerRadius: 0, cutType: 'inner', bitDiameter: 2, depth: 1, depthOfCut: 1, origin: 'center',
    pattern: Object.assign({ enabled: true, style: 'circular', count: 4, radius: 40, startAngle: 0 }, pattern)
  });
  assert.match(gen(params({ radiusTo: 'inside', radiusEdge: 37 })), /Pattern: Circular \[Identical\] n=4 r=40 \[inside 37\] start=0 deg/);
  assert.match(gen(params({ radiusTo: 'outside', radiusEdge: 43 })), /r=40 \[outside 43\] start=/);
  assert.match(gen(params({ radiusTo: 'center', radiusEdge: null })), /r=40 start=/);
});

test('linear pattern header names an Overall size it was set by', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const gcode = gen(baseParams({
    width: 6, height: 6, cornerRadius: 0, cutType: 'inner', bitDiameter: 2, depth: 1, depthOfCut: 1, origin: 'center',
    pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 2, xDist: 22, yDist: 10, xOverall: 50 }
  }));
  assert.match(gcode, /Pattern: Linear 3x2 \[dX=22, dY=10; overall X=50\]/);
});

test('a Center Inset puts the first copy\'s center that far from a corner origin', () => {
  const gen = makeQuickCutGenerator(false).generateDrillProgram;
  const gcode = gen(baseParams({
    bitDiameter: 6, depth: 3, peckDepth: 0, origin: 'front-left',
    inset: { x: 10, y: 10, to: 'center', both: true },
    pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 10, yDist: 10 }
  }));
  assert.match(gcode, /front-left, inset 10mm to centers/);
  assert.match(gcode, /\(Hole 1\/3 at X10\.000 Y10\.000\)/);
  assert.match(gcode, /\(Hole 3\/3 at X30\.000 Y10\.000\)/);
  // An Edge Inset of 10 puts the hole's edge there: its center a bit radius further in.
  assert.match(gen(baseParams({ bitDiameter: 6, depth: 3, peckDepth: 0, origin: 'front-left', inset: 10,
    pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 10, yDist: 10 } })), /\(Hole 1\/3 at X13\.000 Y13\.000\)/);
});

test('a Center Inset changes only the axis it is on: a triangle keeps its Y on a left-center origin', () => {
  const gen = makeQuickCutGenerator(false).generatePolygonProgram;
  const params = (inset) => baseParams({ sides: 3, diameter: 40, cornerRadius: 0, cutType: 'inner', bitDiameter: 6, depth: 1, depthOfCut: 1,
    origin: 'left-center', inset: inset, pattern: { enabled: false } });
  const firstMove = (g) => g.match(/G0 X(-?[\d.]+) Y(-?[\d.]+)/).slice(1).map(Number);
  const edge = firstMove(gen(params(0))), center = firstMove(gen(params({ x: 0, y: 0, to: 'center', both: true })));
  assert.equal(center[1], edge[1], 'Y unchanged');
  assert.notEqual(center[0], edge[0], 'X measured to the center');
  // A center origin is never moved by Center Inset.
  const c = (inset) => firstMove(makeQuickCutGenerator(false).generatePolygonProgram(baseParams({ sides: 3, diameter: 40, cornerRadius: 0, cutType: 'inner',
    bitDiameter: 6, depth: 1, depthOfCut: 1, origin: 'center', inset: inset, pattern: { enabled: false } })));
  assert.deepEqual(c({ x: 5, y: 5, to: 'center', both: true }), c(0));
});

// === Trapezoid (Rectangle with a Top Width) ===

function trapezoidBase(overrides) {
  return baseParams(Object.assign({ width: 600, topWidth: 520, height: 100, cornerRadius: 10, bitDiameter: 6.35, depth: 3, depthOfCut: 3 }, overrides));
}

// Every cutting move's points (lines and arcs, every 0.5 mm) below Z0.
function cutPoints(gcode) {
  const pts = []; let p = { x: 0, y: 0, z: 0 };
  for (const line of gcode.split('\n')) {
    const m = line.match(/^G([0-3])\b/); if (!m) continue;
    const get = (c, v) => { const w = line.match(new RegExp('(?<![A-Z])' + c + '(-?[\\d.]+)')); return w ? +w[1] : v; };
    const n = { x: get('X', p.x), y: get('Y', p.y), z: get('Z', p.z) };
    if (m[1] !== '0' && Math.max(p.z, n.z) < 0) {
      if (m[1] === '1') {
        const k = Math.max(2, Math.ceil(Math.hypot(n.x - p.x, n.y - p.y) / 0.5));
        for (let i = 0; i <= k; i++) pts.push([p.x + (n.x - p.x) * i / k, p.y + (n.y - p.y) * i / k]);
      } else {
        const cx = p.x + get('I', 0), cy = p.y + get('J', 0), r = Math.hypot(p.x - cx, p.y - cy);
        let a0 = Math.atan2(p.y - cy, p.x - cx), a1 = Math.atan2(n.y - cy, n.x - cx);
        if (m[1] === '3' && a1 <= a0) a1 += 2 * Math.PI;
        if (m[1] === '2' && a1 >= a0) a1 -= 2 * Math.PI;
        const k = Math.max(8, Math.ceil(Math.abs(a1 - a0) * r / 0.5));
        for (let i = 0; i <= k; i++) { const a = a0 + (a1 - a0) * i / k; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
      }
    }
    p = n;
  }
  return pts;
}

// Signed distance from the trapezoid as typed (corners rounded by r):
// the distance from its corners pulled in by r, less r.
function trapezoidDistance(params, r) {
  const B = params.width, T = params.topWidth, h = params.height / 2, half = Math.max(B, T) / 2;
  const align = params.topAlign || 'center';
  const b0 = align === 'left' ? -half : align === 'right' ? half - B : -B / 2;
  const t0 = align === 'left' ? -half : align === 'right' ? half - T : -T / 2;
  const v = [[b0, -h], [b0 + B, -h], [t0 + T, h], [t0, h]];
  const n = v.map((a, i) => { const b = v[(i + 1) % 4], L = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[1] - a[1]) / L, -(b[0] - a[0]) / L]; });
  const core = v.map((a, i) => { const p = n[(i + 3) % 4], q = n[i], s = -r / (1 + p[0] * q[0] + p[1] * q[1]); return [a[0] + (p[0] + q[0]) * s, a[1] + (p[1] + q[1]) * s]; });
  return (pt) => {
    let inside = true, toLine = -Infinity, toEdge = Infinity;
    core.forEach((a, i) => {
      const b = core[(i + 1) % 4], ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
      const s = ((pt[0] - a[0]) * ey - (pt[1] - a[1]) * ex) / L;
      toLine = Math.max(toLine, s); if (s > 0) inside = false;
      const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * ex + (pt[1] - a[1]) * ey) / (L * L)));
      toEdge = Math.min(toEdge, Math.hypot(pt[0] - a[0] - t * ex, pt[1] - a[1] - t * ey));
    });
    return (inside ? toLine : toEdge) - r;
  };
}

test('trapezoid: Rectangle with a Top Width cuts a trapezoid; no Top Width (or the same) is the plain rectangle', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  assert.match(gen(trapezoidBase()), /\(QuickCut: Trapezoid\)/);
  assert.match(gen(trapezoidBase()), /Size: 600mm \[bottom\], 520mm \[top, center\] x 100mm/);
  const plain = gen(baseParams());
  assert.equal(gen(baseParams({ topWidth: 0 })), plain);
  assert.equal(gen(baseParams({ topWidth: 50 })), plain);
});

test('trapezoid: the bit runs exactly a bit radius outside or inside the outline, corners included', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const cases = [
    [{}, 3.175, 3.175],
    [{ cutType: 'inner' }, -3.175, -3.175],
    [{ topWidth: 700, topAlign: 'left' }, 3.175, 3.175],
    [{ topAlign: 'right', cornerRadius: 25 }, 3.175, 3.175],
    [{ cutType: 'inner', cornerRadius: 0 }, -3.175, -3.175],
    // Outer with sharp corners: the bit goes round each corner's point.
    [{ cornerRadius: 0 }, 3.175, 3.175],
    [{ cornerRadius: 0, width: 200, topWidth: 20, height: 5 }, 3.175, 3.175]
  ];
  for (const [o, lo, hi] of cases) {
    const p = trapezoidBase(o), dist = trapezoidDistance(p, p.cornerRadius);
    const d = cutPoints(gen(p)).map(dist);
    assert.ok(Math.abs(Math.min(...d) - lo) < 0.002, JSON.stringify(o) + ' nearest ' + Math.min(...d));
    if (hi != null) assert.ok(Math.abs(Math.max(...d) - hi) < 0.002, JSON.stringify(o) + ' furthest ' + Math.max(...d));
  }
});

test('trapezoid: Start Angle turns it about its center', () => {
  const gen = makeQuickCutGenerator(false);
  const p = trapezoidBase({ startAngleDeg: 30 }), dist = trapezoidDistance(p, p.cornerRadius);
  const back = cutPoints(gen.generateRectangleProgram(p)).map(([x, y]) => {
    const a = -30 * Math.PI / 180;
    return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  }).map(dist);
  assert.ok(Math.abs(Math.min(...back) - 3.175) < 0.002 && Math.abs(Math.max(...back) - 3.175) < 0.002);
});

test('trapezoid: a Corner Radius too big for the shape is capped, and the header says so', () => {
  const gcode = makeQuickCutGenerator(false).generateRectangleProgram(trapezoidBase({ cornerRadius: 500 }));
  assert.match(gcode, /Corner Radius: 49\.99\d*mm \[500mm typed; the most that fits\]/);
});

test('trapezoid: clearing leaves nothing but the sharp corners a round bit can\'t reach', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  // The sign, and a tall one whose short top edge runs out early.
  for (const o of [{}, { width: 200, topWidth: 20, height: 150, cornerRadius: 0 }, { stepoverPct: 90 }]) {
    const p = trapezoidBase(Object.assign({ cutType: 'clearing' }, o)), dist = trapezoidDistance(p, p.cornerRadius);
    const pts = cutPoints(gen(p)), r = p.bitDiameter / 2;
    assert.ok(Math.max(...pts.map(dist)) <= -r + 1e-3, 'stays inside');
    const reach = r / Math.sin(Math.atan2(p.height, (p.width - p.topWidth) / 2) / 2);
    const corners = [[-p.width / 2, -p.height / 2], [p.width / 2, -p.height / 2], [p.topWidth / 2, p.height / 2], [-p.topWidth / 2, p.height / 2]];
    const grid = [];
    for (let x = -p.width / 2; x <= p.width / 2; x += 2) for (let y = -p.height / 2; y <= p.height / 2; y += 2) {
      if (dist([x, y]) < -0.05 && corners.every(c => Math.hypot(c[0] - x, c[1] - y) > reach + p.cornerRadius)) grid.push([x, y]);
    }
    const uncut = grid.filter(g => pts.every(q => Math.hypot(q[0] - g[0], q[1] - g[1]) > r + 0.3));
    assert.deepEqual(uncut, [], JSON.stringify(o));
  }
});

test('trapezoid: origin corners are its own corners and edge middles', () => {
  const gen = makeQuickCutGenerator(false);
  const off = (origin) => gen.shapeOriginOffset('rectangle', trapezoidBase({ origin, cornerRadius: 0 }));
  // The back-left corner (corner 4) of a 600/520 x 100 trapezoid is at (-260, 50) from its center.
  assert.deepEqual(off('corner:4'), { x: -260, y: 50 });
  // A box point is the box's: front-left of a 600-wide box.
  assert.deepEqual(off('front-left'), { x: -300, y: -50 });
  // The right edge's middle (corner 6).
  assert.deepEqual(off('corner:6'), { x: 280, y: 0 });
});

test('trapezoid: too small for the bit says so; tabs and dog-bones still work', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  assert.match(gen(trapezoidBase({ width: 5, topWidth: 4, height: 4, cutType: 'inner' })), /WARNING: shape smaller than tool diameter/);
  const tabbed = gen(trapezoidBase({ depth: 6, depthOfCut: 3, tabs: { count: 4, width: 10, height: 1 } }));
  assert.match(tabbed, /Tabs: 4 x 10mm wide, 1mm high/);
  assert.match(gen(trapezoidBase({ cutType: 'inner', cornerRadius: 0, cornerRelief: 'dogbone' })), /dog-bone corners/);
  assert.ok(maxArcRadiusDelta(gen(trapezoidBase())) < GRBL_ARC_TOLERANCE_MM);
});

test('trapezoid: clearing a tall narrow one at a high stepover leaves no ridge down the middle', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  for (const o of [{ width: 40, topWidth: 20, height: 100, stepoverPct: 75 }, { width: 20, topWidth: 10, height: 300, stepoverPct: 90 }]) {
    const p = trapezoidBase(Object.assign({ cutType: 'clearing', cornerRadius: 0, bitDiameter: 6 }, o)), dist = trapezoidDistance(p, 0);
    const pts = cutPoints(gen(p)), r = 3;
    const reach = r / Math.sin(Math.atan2(p.height, (p.width - p.topWidth) / 2) / 2);
    const corners = [[-p.width / 2, -p.height / 2], [p.width / 2, -p.height / 2], [p.topWidth / 2, p.height / 2], [-p.topWidth / 2, p.height / 2]];
    const grid = [];
    for (let x = -p.width / 2; x <= p.width / 2; x += 0.5) for (let y = -p.height / 2; y <= p.height / 2; y += 1) {
      if (dist([x, y]) < -0.05 && corners.every(c => Math.hypot(c[0] - x, c[1] - y) > reach)) grid.push([x, y]);
    }
    assert.deepEqual(grid.filter(g => pts.every(q => Math.hypot(q[0] - g[0], q[1] - g[1]) > r + 0.05)), [], JSON.stringify(o));
  }
});

test('trapezoid: no Corner Relief notch past a top edge too short to keep its corners', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const p = trapezoidBase({ width: 100, topWidth: 2, height: 50, bitDiameter: 6, cutType: 'inner', cornerRadius: 0, cornerRelief: 'dogbone' });
  const top = Math.max(...cutPoints(gen(p)).map(q => q[1]));
  assert.ok(top + 3 <= 25 + 1e-3, 'the bit stays below the top edge, reached ' + (top + 3));
});

test('a tool picked from the menu puts its name after the tool change, as safe ASCII in 79 characters', () => {
  const gen = makeQuickCutGenerator(false);
  assert.match(gen.generateRectangleProgram(baseParams({ toolNumber: 3, toolName: '1/4" Downcut (2 flute)' })),
    /^M6 T3 ; Tool change: 1\/4" Downcut \(2 flute\)$/m);
  const m6 = gen.generateRectangleProgram(baseParams({ toolNumber: 3, toolName: 'Ø6 mm ball! nose? ~' + 'x'.repeat(90) })).split('\n').find(l => l.startsWith('M6'));
  assert.ok(m6.startsWith('M6 T3 ; Tool change: 6 mm ball nose x'), m6);
  assert.ok(m6.length <= 79, m6.length);
  assert.match(gen.generateRectangleProgram(baseParams({ toolNumber: 3 })), /^M6 T3 ; Tool change$/m);
});

test('a tool number starts the program with M6 T, units and G90 again, and a lift back to safe Z', () => {
  const gen = makeQuickCutGenerator(false);
  const g = gen.generateRectangleProgram(baseParams({ toolNumber: 3, safeZHeightMm: -5 }));
  const lines = g.split('\n');
  const m6 = lines.findIndex(l => /^M6 T3\b/.test(l));
  assert.ok(m6 > 0);
  assert.match(lines[m6 + 1], /^G21 G90 /);
  assert.match(lines[m6 + 2], /^G53 G0 Z-5\.000/);
  assert.match(makeQuickCutGenerator(true).generateRectangleProgram(baseParams({ toolNumber: 3 })), /\nM6 T3 .*\nG20 G90 /);
  assert.ok(m6 < lines.findIndex(l => /^M3 /.test(l)));
  assert.match(g, /\(Bit Diameter: [\d.]+mm, T3\)/);
  assert.doesNotMatch(gen.generateRectangleProgram(baseParams({})), /M6/);
});

// === Triangle ===

function triangleBase(overrides) {
  return baseParams(Object.assign({ triangle: { base: 100, left: 80, right: 60 }, cornerRadius: 0, bitDiameter: 6.35, depth: 3, depthOfCut: 3 }, overrides));
}

// The triangle's corners worked out here on their own: base on the front
// edge, peak toward the back, about the center of its box.
function triangleCorners(t) {
  const x = (t.base ** 2 + t.left ** 2 - t.right ** 2) / (2 * t.base), h = Math.sqrt(t.left ** 2 - x ** 2);
  const cx = (Math.min(0, x) + Math.max(t.base, x)) / 2;
  return [[-cx, -h / 2], [t.base - cx, -h / 2], [x - cx, h / 2]];
}

// Signed distance from a convex CCW outline with sharp corners.
function convexDistance(v) {
  return (pt) => {
    let inside = true, toLine = -Infinity, toEdge = Infinity;
    v.forEach((a, i) => {
      const b = v[(i + 1) % v.length], ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
      const s = ((pt[0] - a[0]) * ey - (pt[1] - a[1]) * ex) / L;
      toLine = Math.max(toLine, s); if (s > 0) inside = false;
      const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * ex + (pt[1] - a[1]) * ey) / (L * L)));
      toEdge = Math.min(toEdge, Math.hypot(pt[0] - a[0] - t * ex, pt[1] - a[1] - t * ey));
    });
    return inside ? toLine : toEdge;
  };
}

test('triangle: every way of giving it comes to the same three sides', () => {
  const gen = makeQuickCutGenerator(false);
  const sides = { base: 100, left: 80, right: 60 };
  const m = gen.triangleMeasures(sides);
  assert.ok(Math.abs(m.topAngle - 90) < 1e-9);
  assert.ok(Math.abs(m.height - 48) < 1e-9);
  assert.ok(Math.abs(m.peakOffset - 64) < 1e-9);
  const close = (s) => Math.abs(s.base - 100) < 1e-9 && Math.abs(s.left - 80) < 1e-9 && Math.abs(s.right - 60) < 1e-9;
  assert.ok(close(gen.solveTriangle({ by: 'sss', base: 100, left: 80, right: 60 })));
  assert.ok(close(gen.solveTriangle({ by: 'sas', base: 100, left: 80, leftAngle: m.leftAngle })));
  assert.ok(close(gen.solveTriangle({ by: 'asa', base: 100, leftAngle: m.leftAngle, rightAngle: m.rightAngle })));
  assert.ok(close(gen.solveTriangle({ by: 'height', base: 100, height: 48, peak: 'offset', peakOffset: 64 })));
  const iso = gen.solveTriangle({ by: 'height', base: 60, height: 40, peak: 'center' });
  assert.ok(Math.abs(iso.left - 50) < 1e-9 && Math.abs(iso.right - 50) < 1e-9);
  const right = gen.solveTriangle({ by: 'height', base: 30, height: 40, peak: 'left' });
  assert.ok(Math.abs(right.left - 40) < 1e-9 && Math.abs(right.right - 50) < 1e-9);
  // An obtuse triangle: the peak past the right end.
  const obtuse = gen.triangleMeasures(gen.solveTriangle({ by: 'height', base: 50, height: 20, peak: 'offset', peakOffset: 70 }));
  assert.ok(obtuse.rightAngle > 90 && Math.abs(obtuse.peakOffset - 70) < 1e-9);
});

test('triangle: numbers that make no triangle are refused', () => {
  const gen = makeQuickCutGenerator(false);
  assert.equal(gen.solveTriangle({ by: 'sss', base: 100, left: 40, right: 60 }), null);
  assert.equal(gen.solveTriangle({ by: 'asa', base: 100, leftAngle: 100, rightAngle: 80 }), null);
  assert.equal(gen.solveTriangle({ by: 'sas', base: 100, left: 50, leftAngle: 180 }), null);
  assert.equal(gen.solveTriangle({ by: 'height', base: 100, height: 0 }), null);
  const g = gen.generateRectangleProgram(triangleBase({ triangle: { base: 100, left: 40, right: 60 } }));
  assert.match(g, /\(QuickCut: Triangle\)/);
  assert.match(g, /WARNING: the sides don't make a triangle; nothing to cut/);
  assert.doesNotMatch(g, /^G1 /m);
});

test('triangle: the bit runs a bit radius outside or inside it, and the header gives its sides and angles', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  for (const [o, want] of [[{ cutType: 'outer' }, 3.175], [{ cutType: 'inner' }, -3.175]]) {
    const p = triangleBase(o), g = gen(p), dist = convexDistance(triangleCorners(p.triangle));
    assert.match(g, /\(QuickCut: Triangle\)/);
    assert.match(g, /Sides: 100mm base, 80mm left, 60mm right/);
    assert.match(g, /Angles: 36\.87 deg left, 53\.13 deg right, 90 deg top/);
    const pts = cutPoints(g);
    assert.ok(pts.length > 50);
    for (const pt of pts) assert.ok(Math.abs(dist(pt) - want) < 0.01, JSON.stringify([o, pt, dist(pt)]));
  }
});

test('triangle: clearing reaches all but the corners; origin corners are its own corners and edge middles', () => {
  const gen = makeQuickCutGenerator(false);
  const p = triangleBase({ cutType: 'clearing', stepoverPct: 40 }), dist = convexDistance(triangleCorners(p.triangle));
  const pts = cutPoints(gen.generateRectangleProgram(p));
  for (const pt of pts) assert.ok(dist(pt) <= -3.175 + 0.01);
  // Probe the inside: every point a bit radius in is within a bit radius of the path.
  const v = triangleCorners(p.triangle);
  for (let i = 0; i < 400; i++) {
    const a = Math.random(), b = Math.random() * (1 - a), c = 1 - a - b;
    const q = [a * v[0][0] + b * v[1][0] + c * v[2][0], a * v[0][1] + b * v[1][1] + c * v[2][1]];
    if (dist(q) > -3.175 - 1) continue;
    assert.ok(pts.some(s => Math.hypot(s[0] - q[0], s[1] - q[1]) <= 3.175 + 0.3), JSON.stringify(q));
  }
  const off = (origin) => gen.shapeOriginOffset('rectangle', triangleBase({ origin }));
  // The peak (corner 3) of the 100 / 80 / 60 triangle is 14 right of and 24 up from its box's center.
  const peak = off('corner:3');
  assert.ok(Math.abs(peak.x - 14) < 1e-9 && Math.abs(peak.y - 24) < 1e-9, JSON.stringify(peak));
  const baseMid = off('corner:4');
  assert.ok(Math.abs(baseMid.x - 0) < 1e-9 && Math.abs(baseMid.y + 24) < 1e-9, JSON.stringify(baseMid));
});

test('triangle: Corner Radius, tabs, dog-bones and a pattern work as on the trapezoid', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const rounded = gen(triangleBase({ cornerRadius: 5 }));
  assert.match(rounded, /^G3 /m);
  assert.match(gen(triangleBase({ depth: 6, depthOfCut: 3, tabs: { count: 3, width: 8, height: 1 } })), /Tabs?:/i);
  assert.match(gen(triangleBase({ cutType: 'inner', cornerRelief: 'dogbone' })), /dog-bone corners/);
  assert.match(gen(triangleBase({ pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 1, xDist: 120, yDist: 0 } })), /Instance 2\/2/);
});

// === Ellipse, Arch, Star ===

// Distance from a closed outline given as dense points, signed: negative inside.
function outlineDistance(pts, inside) {
  return (q) => {
    let best = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length], ex = b[0] - a[0], ey = b[1] - a[1], L2 = ex * ex + ey * ey;
      const t = L2 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * ex + (q[1] - a[1]) * ey) / L2)) : 0;
      best = Math.min(best, Math.hypot(q[0] - a[0] - t * ex, q[1] - a[1] - t * ey));
    }
    return inside(q) ? -best : best;
  };
}
function ellipsePts(a, b) {
  return Array.from({ length: 4000 }, (_, i) => { const t = 2 * Math.PI * i / 4000; return [a * Math.cos(t), b * Math.sin(t)]; });
}
function archPts(W, H, h, pointed) {
  const a = W / 2, yc = H / 2 - h, pts = [[-a, -H / 2], [a, -H / 2]];
  if (pointed) {
    const R = (a * a + h * h) / (2 * a), cx = a - R, apex = Math.atan2(h, -cx), right = [];
    for (let i = 0; i <= 2000; i++) { const t = apex * i / 2000; right.push([cx + R * Math.cos(t), yc + R * Math.sin(t)]); }
    return pts.concat(right, right.slice().reverse().map(p => [-p[0], p[1]]));
  }
  for (let i = 0; i <= 4000; i++) { const u = Math.PI * i / 4000; pts.push([a * Math.cos(u), yc + h * Math.sin(u)]); }
  return pts;
}
function pointInPolygon(pts) {
  return (q) => {
    let c = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > q[1]) !== (yj > q[1]) && q[0] < (xj - xi) * (q[1] - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
}
function shapeBase(overrides) {
  return baseParams(Object.assign({ cornerRadius: 0, bitDiameter: 6.35, depth: 3, depthOfCut: 3 }, overrides));
}

test('ellipse: the bit runs a bit radius outside or inside it, within 0.02 mm', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  for (const [cutType, want] of [['outer', 3.175], ['inner', -3.175]]) {
    const p = shapeBase({ kind: 'ellipse', width: 200, height: 80, cutType }), g = gen(p);
    assert.match(g, /\(QuickCut: Ellipse\)/);
    assert.match(g, /Size: 200mm x 80mm/);
    const pts = ellipsePts(100, 40), dist = outlineDistance(pts, pointInPolygon(pts));
    const cut = cutPoints(g);
    assert.ok(cut.length > 100);
    for (const q of cut) assert.ok(Math.abs(dist(q) - want) < 0.02, JSON.stringify([cutType, q, dist(q)]));
  }
});

test('ellipse: clearing stays inside and leaves no gap; no Corner Relief on it', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const p = shapeBase({ kind: 'ellipse', width: 120, height: 60, cutType: 'clearing', stepoverPct: 40 });
  const pts = ellipsePts(60, 30), inside = pointInPolygon(pts), dist = outlineDistance(pts, inside);
  const cut = cutPoints(gen(p));
  for (const q of cut) assert.ok(dist(q) <= -3.175 + 0.02);
  for (let i = 0; i < 300; i++) {
    const q = [(Math.random() - 0.5) * 120, (Math.random() - 0.5) * 60];
    if (!inside(q) || dist(q) > -3.175 - 0.5) continue;
    assert.ok(cut.some(s => Math.hypot(s[0] - q[0], s[1] - q[1]) <= 3.175 + 0.3), JSON.stringify(q));
  }
  assert.doesNotMatch(gen(shapeBase({ kind: 'ellipse', width: 120, height: 60, cutType: 'inner', cornerRelief: 'dogbone' })), /dog-bone/);
});

test('arch: round and pointed tops, outer cut a bit radius off; bad numbers refused', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  for (const [style, h] of [['round', 40], ['round', 100], ['pointed', 90]]) {
    const p = shapeBase({ kind: 'arch', width: 120, height: 160, archRise: h, archStyle: style, cutType: 'outer' }), g = gen(p);
    assert.match(g, /\(QuickCut: Arch\)/);
    const pts = archPts(120, 160, h, style === 'pointed'), dist = outlineDistance(pts, pointInPolygon(pts));
    for (const q of cutPoints(g)) assert.ok(Math.abs(dist(q) - 3.175) < 0.02, JSON.stringify([style, h, q, dist(q)]));
  }
  assert.match(gen(shapeBase({ kind: 'arch', width: 120, height: 160, archRise: 40, archStyle: 'pointed' })), /pointed top must rise at least half the width; nothing to cut/);
  assert.match(gen(shapeBase({ kind: 'arch', width: 120, height: 60, archRise: 80 })), /rise is more than the height; nothing to cut/);
  // Corner Radius rounds the front corners; the origin points are its own.
  assert.match(gen(shapeBase({ kind: 'arch', width: 120, height: 160, archRise: 60, cornerRadius: 10 })), /^G3 /m);
  const off = makeQuickCutGenerator(false).shapeOriginOffset('rectangle', shapeBase({ kind: 'arch', width: 120, height: 160, archRise: 60, origin: 'corner:4' }));
  assert.ok(Math.abs(off.x) < 1e-9 && Math.abs(off.y - 80) < 1e-9, JSON.stringify(off));
});

test('star: Outer and Inner cuts a bit radius off its edges, a point up at Start Angle 0', () => {
  const gen = makeQuickCutGenerator(false);
  const params = (o) => shapeBase(Object.assign({ kind: 'star', sides: 5, diameter: 120, innerDiameter: 50, origin: 'shape-center' }, o));
  const v = gen.starVertices(params({}));
  assert.ok(Math.abs(v[0].x) < 1e-9 && Math.abs(v[0].y - 60) < 1e-9);
  const pts = v.map(p => [p.x, p.y]), dist = outlineDistance(pts, pointInPolygon(pts));
  for (const [cutType, want] of [['outer', 3.175], ['inner', -3.175]]) {
    const g = gen.generatePolygonProgram(params({ cutType }));
    assert.match(g, /\(QuickCut: Star\)/);
    const cut = cutPoints(g);
    assert.ok(cut.length > 50);
    for (const q of cut) assert.ok(Math.abs(dist(q) - want) < 0.01, JSON.stringify([cutType, q, dist(q)]));
  }
  assert.match(gen.generatePolygonProgram(params({ diameter: 12, innerDiameter: 6, cutType: 'inner' })), /star too small for the bit/);
  assert.match(gen.generatePolygonProgram(params({ innerDiameter: 130 })), /inner diameter must be less than the diameter/);
  // Its points, then its inner corners, are origin corners.
  const off = gen.shapeOriginOffset('polygon', params({ origin: 'corner:1' }));
  assert.ok(Math.abs(off.x) < 1e-9 && Math.abs(off.y - 60) < 1e-9, JSON.stringify(off));
});

test('a pattern of curved copies reuses one worked-out shape and stays quick', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  const t0 = Date.now();
  const g = gen(shapeBase({ kind: 'ellipse', width: 300, height: 200, cutType: 'clearing', depth: 6, depthOfCut: 3,
    pattern: { enabled: true, style: 'linear', xCount: 4, yCount: 4, xDist: 320, yDist: 220 } }));
  assert.equal((g.match(/Instance/g) || []).length, 16);
  assert.ok(Date.now() - t0 < 4000, 'took ' + (Date.now() - t0) + ' ms');
});

test('triangle: a peak leaning past the left end widens its box, so a box origin is still on the shape', () => {
  const gen = makeQuickCutGenerator(false);
  // 100 / 30 / 125: the peak is past the base's left end.
  const p = shapeBase({ triangle: { base: 100, left: 30, right: 125 }, origin: 'front-left', cutType: 'outer' });
  const xs = cutPoints(gen.generateRectangleProgram(p)).map(q => q[0]);
  assert.ok(Math.abs(Math.min(...xs) + 3.175) < 0.01, String(Math.min(...xs)));
});

test('arch: Corner Radius is capped by how far in the shape goes, not by its curve\'s short edges', () => {
  const gen = makeQuickCutGenerator(false).generateRectangleProgram;
  assert.match(gen(shapeBase({ kind: 'arch', width: 200, height: 100, archRise: 10, cornerRadius: 5 })), /Corner Radius: 5mm/);
  assert.match(gen(shapeBase({ kind: 'arch', width: 60, height: 80, archRise: 60, archStyle: 'pointed', cornerRadius: 5 })), /Corner Radius: 5mm/);
});

test('tabs: one on an edge that wraps through the start point is still the tab\'s width', () => {
  const gen = makeQuickCutGenerator(false);
  const segs = gen.computeTrapezoidGeom(shapeBase({ kind: 'arch', width: 200, height: 150, archRise: 100 })).segs;
  for (const iv of gen.tabIntervals(segs, { count: 4, width: 8, height: 1 }, 6.35)) {
    assert.ok(iv.start >= 0 && iv.end > iv.start && iv.end - iv.start < 14.36 + 1e-6, JSON.stringify(iv));
  }
});

test('no straight plunges into the stock: every pass ramps in, and off each tab, at 5° or less', () => {
  const base = { bitDiameter: 6.35, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, spindleDelay: 1, depth: 18.5, depthOfCut: 6, origin: 'center' };
  for (const imperial of [false, true]) {
    const g = makeQuickCutGenerator(imperial);
    const k = imperial ? 1 / 25.4 : 1;
    const tabs = { count: 4, width: 8 * k, height: 3 * k };
    const s = (o) => Object.fromEntries(Object.entries({ ...base, ...o }).map(([n, v]) => [n, typeof v === 'number' && !/Rate|Rpm|sides|Delay/.test(n) ? v * k : v]));
    const jobs = [
      ['rectangle', g.generateRectangleProgram(s({ width: 200, height: 100, cutType: 'outer', tabs }))],
      ['rectangle dog-bones', g.generateRectangleProgram(s({ width: 200, height: 100, cutType: 'inner', cornerRelief: 'dogbone' }))],
      ['circle', g.generateCircleProgram(s({ diameter: 80, cutType: 'outer', tabs }))],
      ['hexagon', g.generatePolygonProgram(s({ diameter: 100, sides: 6, cutType: 'outer', tabs }))],
      ['hexagon pocket', g.generatePolygonProgram(s({ diameter: 100, sides: 6, cutType: 'clearing', depth: 6, depthOfCut: 2 }))],
      ['rounded hexagon pocket', g.generatePolygonProgram(s({ diameter: 100, sides: 6, cutType: 'clearing', cornerRadius: 10, depth: 6, depthOfCut: 2 }))],
      ['star', g.generatePolygonProgram(s({ kind: 'star', diameter: 120, innerDiameter: 50, sides: 5, cutType: 'outer', bitDiameter: 3.175, depthOfCut: 3 }))],
      ['ellipse pocket', g.generateRectangleProgram(s({ kind: 'ellipse', width: 120, height: 80, cutType: 'clearing', depth: 6, depthOfCut: 2 }))],
      ['arch', g.generateRectangleProgram(s({ kind: 'arch', width: 100, height: 120, archRise: 50, cutType: 'outer', tabs }))],
      ['slot centre line', g.generateSlotProgram(s({ slotType: 'straight', length: 60, width: 6.35, cutType: 'center', depth: 6, depthOfCut: 2 }))],
      ['slot clearing', g.generateSlotProgram(s({ slotType: 'straight', length: 60, width: 20, cutType: 'clearing', depth: 6, depthOfCut: 2 }))],
      ['slot outline', g.generateSlotProgram(s({ slotType: 'straight', length: 60, width: 20, cutType: 'outer', depth: 6, depthOfCut: 2, tabs }))],
      // A helix on a radius under half the bit's is a plunge: Z at the Plunge Rate (helixSlope).
      ['small circle helix', g.generateCircleProgram(s({ diameter: 7, cutType: 'inner', depth: 6, depthOfCut: 6 })), 16],
      // Too short for 5°: 8 trips, steeper, still not a plunge.
      ['short slot', g.generateSlotProgram(s({ slotType: 'straight', length: 8, width: 6.35, cutType: 'center', depth: 18, depthOfCut: 6 })), 25],
      ['two rectangles', g.generateRectangleProgram(s({ width: 50, height: 30, cutType: 'outer', tabs,
        pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 1, xDist: 80, yDist: 0 } }))]
    ];
    for (const [name, gcode, maxDeg = 5.1] of jobs) {
      // Slope over each whole ramp: Z is to 0.001, too coarse for one short move.
      // A straight drop is fine back down to a floor already cut: the
      // deepest Z reached at that point, or on this copy (floor; a rapid
      // to a point not yet visited starts the next copy).
      let x = 0, y = 0, z = 10, ramps = 0, run = null, floor = 0;
      const floors = new Map(), at = (px, py) => px.toFixed(3) + ',' + py.toFixed(3);
      const endRun = () => {
        if (run) assert.ok(run.drop / run.len <= Math.tan(maxDeg * Math.PI / 180), `${name}: ramp too steep near ${run.at}`);
        run = null;
      };
      for (const raw of gcode.split('\n')) {
        const l = raw.replace(/;.*$/, '').trim();
        if (!/^G[0123]\b/.test(l)) continue;
        const v = (a) => { const m = l.match(new RegExp(a + '(-?[\\d.]+)')); return m ? +m[1] : null; };
        const nx = v('X') ?? x, ny = v('Y') ?? y, nz = v('Z') ?? z;
        let len = Math.hypot(nx - x, ny - y);
        if (/^G[23]/.test(l)) {
          const cx = x + v('I'), cy = y + v('J');
          let sweep = Math.atan2(ny - cy, nx - cx) - Math.atan2(y - cy, x - cx);
          if (/^G2/.test(l)) sweep = -sweep;
          while (sweep <= 1e-9) sweep += 2 * Math.PI;
          len = Math.hypot(v('I'), v('J')) * sweep;
        }
        if (nz < z - 1e-6 && nz < Math.min(floor, floors.get(at(nx, ny)) ?? 0) - 1e-6) {
          assert.ok(len > 1e-6, `${name}${imperial ? ' (inch)' : ''}: straight plunge ${l} from Z${z}`);
          if (!run) { run = { drop: 0, len: 0, at: l }; ramps++; }
          run.drop += z - nz; run.len += len;
        } else endRun();
        if (/^G0/.test(l) && (nx !== x || ny !== y) && !floors.has(at(nx, ny))) floor = 0;
        if (!/^G0/.test(l)) for (const k of [at(x, y), at(nx, ny)]) floors.set(k, Math.min(floors.get(k) ?? 0, Math.max(z, nz)));
        x = nx; y = ny; z = nz; floor = Math.min(floor, z);
      }
      endRun();
      assert.ok(ramps > 0, name);
    }
  }
});

test('ramps stay out of the tabs: nothing below a tab\'s top cuts where a tab stands', () => {
  const g = makeQuickCutGenerator(false);
  const tabsOf = (count, width, height) => ({ count, width, height });
  const jobs = [
    g.generateRectangleProgram(shapeBase({ width: 30, height: 20, cutType: 'outer', depth: 18.5, depthOfCut: 3, tabs: tabsOf(8, 6, 10) })),
    g.generateRectangleProgram(shapeBase({ width: 120, height: 60, cutType: 'outer', depth: 12, depthOfCut: 2, tabs: tabsOf(6, 10, 4) })),
    g.generatePolygonProgram(shapeBase({ diameter: 80, sides: 6, cutType: 'inner', depth: 12, depthOfCut: 2, tabs: tabsOf(6, 8, 3) }))
  ];
  for (const gcode of jobs) {
    // The tab tops, as the moves made at a tab's Z, then every straight
    // move below them, sampled along its length.
    const tabRuns = [], deep = [];
    let x = 0, y = 0, z = 10, tabZ = null, onTab = false;
    for (const raw of gcode.split('\n')) {
      const isTab = /; Tab/.test(raw), l = raw.replace(/;.*$/, '').trim();
      if (!/^G[0123]\b/.test(l)) continue;
      const v = (a) => { const m = l.match(new RegExp(a + '(-?[\\d.]+)')); return m ? +m[1] : null; };
      const nx = v('X') ?? x, ny = v('Y') ?? y, nz = v('Z') ?? z;
      if (isTab) { tabZ = nz; onTab = true; } else if (nz !== z) onTab = false;
      if (onTab && nz === z && /^G1/.test(l)) tabRuns.push([x, y, nx, ny]);
      if (!onTab && /^G1/.test(l) && tabZ != null && Math.max(z, nz) < tabZ - 1e-3) deep.push([x, y, nx, ny]);
      x = nx; y = ny; z = nz;
    }
    assert.ok(tabRuns.length > 0 && deep.length > 0);
    const inside = (p, [ax, ay, bx, by]) => {
      const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
      if (L < 0.1) return false;
      const t = ((p[0] - ax) * dx + (p[1] - ay) * dy) / (L * L);
      if (t * L < 0.05 || (1 - t) * L < 0.05) return false;
      return Math.hypot(ax + t * dx - p[0], ay + t * dy - p[1]) < 1e-3;
    };
    for (const [ax, ay, bx, by] of deep) {
      for (let i = 0; i <= 20; i++) {
        const p = [ax + (bx - ax) * i / 20, ay + (by - ay) * i / 20];
        for (const run of tabRuns) assert.ok(!inside(p, run), 'cut below a tab at ' + p.map(n => n.toFixed(3)));
      }
    }
  }
});

test('Z never comes down faster than the plunge rate: steep ramps and tight helixes slow their feed', () => {
  const g = makeQuickCutGenerator(false);
  const base = { bitDiameter: 6.35, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, spindleDelay: 1, origin: 'center' };
  const jobs = [
    g.generateSlotProgram({ ...base, slotType: 'straight', length: 7.5, width: 6.35, cutType: 'center', depth: 18, depthOfCut: 6 }),
    g.generateCircleProgram({ ...base, diameter: 6.4, cutType: 'inner', depth: 18, depthOfCut: 6 }),
    g.generateCircleProgram({ ...base, diameter: 7, cutType: 'inner', depth: 18, depthOfCut: 6 }),
    g.generateCircleProgram({ ...base, diameter: 40, cutType: 'inner', depth: 18, depthOfCut: 6 })
  ];
  for (const gcode of jobs) {
    let x = 0, y = 0, z = 10, f = 0;
    for (const raw of gcode.split('\n')) {
      const l = raw.replace(/;.*$/, '').replace(/\(.*\)/, '').trim();
      const v = (a) => { const m = l.match(new RegExp('\\b' + a + '(-?[\\d.]+)')); return m ? +m[1] : null; };
      if (v('F') != null) f = v('F');
      if (!/^G[0123]\b/.test(l)) continue;
      const nx = v('X') ?? x, ny = v('Y') ?? y, nz = v('Z') ?? z;
      let len = Math.hypot(nx - x, ny - y);
      if (/^G[23]/.test(l)) {
        const cx = x + v('I'), cy = y + v('J');
        let sweep = Math.atan2(ny - cy, nx - cx) - Math.atan2(y - cy, x - cx);
        if (/^G2/.test(l)) sweep = -sweep;
        while (sweep <= 1e-9) sweep += 2 * Math.PI;
        len = Math.hypot(v('I'), v('J')) * sweep;
      }
      if (/^G[123]/.test(l) && nz < z - 1e-6 && nz < 0) {
        const zSpeed = f * (z - nz) / Math.hypot(len, z - nz);
        assert.ok(zSpeed <= 400 * 1.02, `Z at ${zSpeed.toFixed(0)} mm/min on ${l}`);
      }
      x = nx; y = ny; z = nz;
    }
  }
  // A hole barely bigger than the bit plunges once a pass instead of 64 tiny turns.
  const tiny = jobs[1].split('\n').filter(l => /^G3/.test(l)).length;
  assert.ok(tiny < 20, String(tiny));
});

test('a Center slot no longer than the bit is refused; a round Inner slot is still fine', () => {
  const g = makeQuickCutGenerator(false);
  const b = { bitDiameter: 6.35, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, origin: 'center', depth: 6, depthOfCut: 6, slotType: 'straight' };
  assert.match(g.generateSlotProgram({ ...b, length: 2, width: 6.35, cutType: 'center' }), /no longer than the bit is wide/);
  assert.doesNotMatch(g.generateSlotProgram({ ...b, length: 20, width: 20, cutType: 'inner' }), /WARNING/);
});

test('circle clearing in a hole a little bigger than the bit helixes the same in mm and inch', () => {
  const helixes = (imperial) => {
    const k = imperial ? 1 / 25.4 : 1;
    const p = makeQuickCutGenerator(imperial).generateCircleProgram({ bitDiameter: 6.35 * k, feedRate: 1500, plungeFeedRate: 400,
      spindleRpm: 18000, origin: 'center', depth: 6 * k, depthOfCut: 6 * k, diameter: 7 * k, cutType: 'clearing' });
    return p.split('\n').some(l => /^G3 .*Z-/.test(l));
  };
  assert.equal(helixes(false), true);
  assert.equal(helixes(true), true);
});

function chamferParams(overrides) {
  return Object.assign({
    bitDiameter: 12.7, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, origin: 'center',
    diameter: 40, cutType: 'outer', depth: 6, depthOfCut: 2,
    chamfer: { width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 2 }
  }, overrides || {});
}
function chamferArcs(gcode) {
  return gcode.split('\n').filter(l => /^G[23]\b/.test(l)).map(l => {
    const a = parseArc(l);
    return { r: Math.hypot(a.i, a.j), z: /Z(-?[\d.]+)/.test(l) ? parseFloat(l.match(/Z(-?[\d.]+)/)[1]) : null };
  });
}
const chamferWith = (c, o) => chamferParams(Object.assign({ chamfer: Object.assign({}, chamferParams().chamfer, c) }, o || {}));
const near = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label || ''} ${a} vs ${b}`);
const lowestZ = (gcode) => Math.min(...gcode.split('\n').filter(l => /^G[0-3]\b/.test(l) && /Z-/.test(l)).map(l => +l.match(/Z(-?[\d.]+)/)[1]));
// Z speed of every move that goes down while cutting, at most the plunge rate.
function assertZNoFasterThan(gcode, plunge) {
  let x = 0, y = 0, z = 10, f = 0;
  for (const l of gcode.split('\n')) {
    if (!/^G[0-3]\b/.test(l)) continue;
    const w = (k) => (new RegExp('(?<![A-Z])' + k + '(-?[\\d.]+)').exec(l) || [])[1];
    if (w('F')) f = +w('F');
    const nx = w('X') != null ? +w('X') : x, ny = w('Y') != null ? +w('Y') : y, nz = w('Z') != null ? +w('Z') : z;
    if (/^G[123]/.test(l) && nz < z - 1e-6 && nz < 0) {
      const len = /^G[23]/.test(l) ? Math.PI * Math.hypot(+w('I') || 0, +w('J') || 0) / 2 : Math.hypot(nx - x, ny - y);
      assert.ok(f * (z - nz) / Math.hypot(len, z - nz) <= plunge * 1.02, l);
    }
    x = nx; y = ny; z = nz;
  }
}

test('chamfer tip offset: at most 1 mm, else the far wall, the bottom, the reach or the room in a hole', () => {
  const g = makeQuickCutGenerator(false);
  // Every limit wider than 1 mm: the cap.
  near(g.circleChamferPlan(chamferParams()).tipOffset, 1, 'cap');
  // The slot around a part: (Cut Bit 2 - margin 0.2 - width 1) / 2.
  near(g.circleChamferPlan(chamferWith({ cutBit: 2 })).tipOffset, 0.4, 'far wall');
  // The bottom: 1.5 deep - 0.2 - 1.
  near(g.circleChamferPlan(chamferWith({ cutDepth: 1.5 }, { cutType: 'inner' })).tipOffset, 0.3, 'floor');
  // The reach: 90% of a 2.4 mm V-bit's radius, less the width.
  near(g.circleChamferPlan(chamferWith({ width: 0.2, cutDepth: 20 }, { cutType: 'inner', bitDiameter: 2.4 })).tipOffset, 0.88, 'reach');
  // A 1.2 mm hole: the tip stops at its center.
  const small = g.circleChamferPlan(chamferWith({ width: 0.2, cutDepth: 20 }, { cutType: 'inner', diameter: 1.2 }));
  near(small.tipOffset, 0.6, 'center'); near(small.pathRadius, 0, 'center path');
  // Through: no lower than the chamfer is deep, and never more than 1 mm.
  near(g.circleChamferPlan(chamferWith({ width: 0.2, cutDepth: 0 }, { cutType: 'inner', diameter: 5.1, bitDiameter: 4 })).tipOffset, 0.2, 'through, shallow');
  const deep60 = g.circleChamferPlan(chamferWith({ width: 2, angle: 60, cutDepth: 0 }, { cutType: 'inner' }));
  near(deep60.tipOffset, 1, 'through, 60 degrees'); near(deep60.deepest, 2 / Math.tan(Math.PI / 6) + 1);
  // 60 degrees: the far wall (2 - 0.2 - 1) / (2 tan 30) and a shallow bottom 2.5 - 0.2 - 1.732.
  near(g.circleChamferPlan(chamferWith({ angle: 60, cutBit: 2 })).tipOffset, 0.8 / (2 * Math.tan(Math.PI / 6)));
  near(g.circleChamferPlan(chamferWith({ angle: 60, cutDepth: 2.5 }, { cutType: 'inner' })).tipOffset, 2.5 - 0.2 - 1 / Math.tan(Math.PI / 6));
});

test('circle chamfer: the path is the edge moved out (part) or in (hole) by the tip\'s inset, the flank meeting the chamfer', () => {
  const g = makeQuickCutGenerator(false);
  const outer = g.generateCircleProgram(chamferParams({ toolNumber: 22 }));
  assert.match(outer, /^M6 T22/m);
  assert.match(outer, /\(V-bit: 90 deg tip to tip, 12\.7mm across\)/);
  assert.match(outer, /\(Deepest: Z-2\.000\)/);
  assert.match(outer, /\(Run it after the part is cut out, its slot clear\)/);
  for (const a of chamferArcs(outer)) near(Math.round(a.r * 1e4) / 1e4, 21, 'outer radius');
  assert.equal(lowestZ(outer), -2);
  // The flank, from the tip at radius 21 and Z-2, meets the top 1 mm in from the 20 mm edge.
  near(21 - 2 * Math.tan(Math.PI / 4), 19);
  const inner = g.generateCircleProgram(chamferParams({ cutType: 'inner' }));
  assert.match(inner, /with the hole cleared out/);
  for (const a of chamferArcs(inner)) near(Math.round(a.r * 1e4) / 1e4, 19, 'inner radius');
});

test('circle chamfer: refused when too wide for the V-bit, deeper than the cut, or no Cut Bit around a part', () => {
  const g = makeQuickCutGenerator(false);
  assert.match(g.generateCircleProgram(chamferWith({ width: 3 }, { bitDiameter: 6 })), /wider than the V-bit reaches; nothing to cut/);
  assert.match(g.generateCircleProgram(chamferWith({ cutDepth: 0.5 })), /deeper than the cut; nothing to cut/);
  assert.match(g.generateCircleProgram(chamferWith({ cutBit: 0 })), /no Cut Bit/);
  assert.doesNotMatch(g.generateCircleProgram(chamferWith({ cutBit: 0 }, { cutType: 'inner' })), /WARNING/);
  assert.doesNotMatch(g.generateCircleProgram(chamferWith({ width: 3 }, { bitDiameter: 6 })), /^G3/m);
  // Settings from before Cut Bit: Cut Width.
  near(g.circleChamferPlan(chamferWith({ cutBit: undefined, cutWidth: 2 })).tipOffset, 0.4);
});

test('chamfer passes: about the same material each, ramped no faster than the Plunge Rate, a lap at each depth', () => {
  const g = makeQuickCutGenerator(false);
  const params = chamferWith({ width: 3, depthOfCut: 1 });
  const big = g.generateCircleProgram(params);
  const laps = big.split('\n').filter(l => /^G3 .* J0 F\d+$/.test(l));
  assert.equal(laps.length, 3, 'a full lap at each of the 3 depths');
  // The chamfer's area grows with the square of its depth: 3 * sqrt(k / 3), then the 1 mm tip offset.
  const zs = [...new Set(big.split('\n').filter(l => /^G3 .*Z-/.test(l)).map(l => +l.match(/Z(-?[\d.]+)/)[1]))];
  for (const k of [1, 2, 3]) assert.ok(zs.includes(-+(3 * Math.sqrt(k / 3) + 1).toFixed(3)), `pass ${k}: ${zs}`);
  assertZNoFasterThan(big, 400);
  assertZNoFasterThan(g.generateCircleProgram(chamferWith({ depthOfCut: 3, cutDepth: 20 }, { diameter: 6, cutType: 'inner', bitDiameter: 6.35 })), 400);
});

test('circle chamfer: the same in inches, scaled; width 0 is the ordinary cut', () => {
  const k = 1 / 25.4;
  const mm = makeQuickCutGenerator(false).circleChamferPlan(chamferWith({ cutBit: 2 }));
  const inch = makeQuickCutGenerator(true).circleChamferPlan(chamferParams({
    bitDiameter: 12.7 * k, diameter: 40 * k, depth: 6 * k, depthOfCut: 2 * k,
    chamfer: { width: 1 * k, angle: 90, cutDepth: 6 * k, cutBit: 2 * k, depthOfCut: 2 * k } }));
  assert.ok(Math.abs(inch.tipOffset / k - mm.tipOffset) < 0.01, `${inch.tipOffset / k} vs ${mm.tipOffset}`);
  const g = makeQuickCutGenerator(false);
  const plain = chamferParams(); delete plain.chamfer;
  assert.equal(g.generateCircleProgram(chamferWith({ width: 0 })), g.generateCircleProgram(plain));
});

// Where a program's moves go: the farthest X and Y the tool reaches at or
// below `z` (arcs sampled), and the lowest Z.
function reach(gcode, z) {
  let x = 0, y = 0, cz = 10, maxX = -Infinity, maxY = -Infinity, minX = Infinity, minZ = Infinity;
  for (const l of gcode.split('\n')) {
    if (!/^G[0-3]\b/.test(l)) continue;
    const w = (k) => (new RegExp('(?<![A-Z])' + k + '(-?[\\d.]+)').exec(l) || [])[1];
    const nx = w('X') != null ? +w('X') : x, ny = w('Y') != null ? +w('Y') : y, nz = w('Z') != null ? +w('Z') : cz;
    const pts = [[nx, ny]];
    if (/^G[23]/.test(l)) {
      const cx = x + +(w('I') || 0), cy = y + +(w('J') || 0), r = Math.hypot(x - cx, y - cy);
      let a0 = Math.atan2(y - cy, x - cx), a1 = Math.atan2(ny - cy, nx - cx);
      const ccw = /^G3/.test(l);
      if (ccw && a1 <= a0) a1 += 2 * Math.PI; if (!ccw && a1 >= a0) a1 -= 2 * Math.PI;
      for (let i = 1; i < 32; i++) { const a = a0 + (a1 - a0) * i / 32; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
    }
    if (nz <= z + 1e-9 && cz <= z + 1e-9) for (const [px, py] of pts) { maxX = Math.max(maxX, px); maxY = Math.max(maxY, py); minX = Math.min(minX, px); }
    minZ = Math.min(minZ, nz);
    x = nx; y = ny; cz = nz;
  }
  return { maxX, maxY, minX, minZ };
}
const rectChamfer = (o, c) => Object.assign({
  bitDiameter: 12.7, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, origin: 'center',
  width: 50, height: 30, cornerRadius: 0, cutType: 'outer', depth: 6, depthOfCut: 2,
  chamfer: Object.assign({ width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 2 }, c || {})
}, o || {});

test('rectangle chamfer: outside a part, its path is the outline pushed out by the tip offset', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateRectangleProgram(rectChamfer({ toolNumber: 22 }));
  assert.match(gcode, /^\(QuickCut: Rectangle chamfer\)/);
  assert.match(gcode, /^M6 T22/m);
  assert.doesNotMatch(gcode, /WARNING/);
  const r = reach(gcode, -0.001);
  assert.ok(Math.abs(r.maxX - 26) < 1e-3, String(r.maxX));
  assert.ok(Math.abs(r.maxY - 16) < 1e-3, String(r.maxY));
  assert.equal(r.minZ, -2);
  // Rounded corners grow by the offset.
  for (const l of g.generateRectangleProgram(rectChamfer({ cornerRadius: 5 })).split('\n').filter(l => /^G[23]\b/.test(l) && !/Z/.test(l))) {
    assert.ok(Math.abs(Math.hypot(+/I(-?[\d.]+)/.exec(l)[1], +/J(-?[\d.]+)/.exec(l)[1]) - 6) < 1e-3, l);
  }
});

test('rectangle chamfer: a pocket\'s corners follow the cut bit\'s rounding, so the tip never runs into it', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateRectangleProgram(rectChamfer({ cutType: 'inner' }));
  assert.ok(Math.abs(reach(gcode, -0.001).maxX - 24) < 1e-3);
  // The pocket's corners are the 6.35 mm cut bit's radius: the path's are that less the 1 mm inset.
  const arcs = gcode.split('\n').filter(l => /^G[23]\b/.test(l) && !/Z/.test(l));
  assert.equal(arcs.length, 4);
  for (const l of arcs) assert.ok(Math.abs(Math.hypot(+/I(-?[\d.]+)/.exec(l)[1], +/J(-?[\d.]+)/.exec(l)[1]) - 2.175) < 1e-3, l);
  // A tip inset past the cut bit's radius: sharp corners, as the real wall's offset is.
  assert.equal(g.generateRectangleProgram(rectChamfer({ cutType: 'inner' }, { cutBit: 1.5 })).split('\n').filter(l => /^G[23]\b/.test(l)).length, 0);
});

test('rectangle chamfer: a narrow pocket limits the tip; a square one shrinks to a plunge at its center', () => {
  const g = makeQuickCutGenerator(false);
  near(g.chamferPlanFor('rectangle', rectChamfer({ cutType: 'inner', height: 1.6 }, { width: 0.2, cutDepth: 20 })).tipOffset, 0.8);
  const point = g.generateRectangleProgram(rectChamfer({ cutType: 'inner', width: 1.6, height: 1.6 }, { width: 0.5, cutDepth: 20, cutBit: 1 }));
  assert.match(point, /^G0 X0\.000 Y0\.000$/m);
  assert.match(point, /^G1 Z-1\.300 F400$/m);
  assertZNoFasterThan(g.generateRectangleProgram(rectChamfer({}, { width: 3, depthOfCut: 1 })), 400);
  assert.match(g.generateRectangleProgram(rectChamfer({}, { cutDepth: 0.5 })), /deeper than the cut; nothing to cut/);
});

test('rectangle chamfer: a rotated pattern chamfers each copy, the same in inches', () => {
  const g = makeQuickCutGenerator(false);
  const gcode = g.generateRectangleProgram(rectChamfer({ startAngleDeg: 30, pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 80, yDist: 0 } }));
  assert.equal((gcode.match(/^\(Instance /gm) || []).length, 3);
  const k = 1 / 25.4;
  const inch = makeQuickCutGenerator(true).chamferPlanFor('rectangle', rectChamfer({ bitDiameter: 12.7 * k, width: 50 * k, height: 30 * k, depth: 6 * k, depthOfCut: 2 * k },
    { width: k, cutDepth: 6 * k, cutBit: 2 * k, depthOfCut: 2 * k }));
  assert.ok(Math.abs(inch.tipOffset / k - 0.4) < 0.01);
});

const drillParams = (o) => Object.assign({
  bitDiameter: 5, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, depth: 10, peckDepth: 3, peckMode: 'clear', dwell: 0,
  origin: 'front-left', inset: { x: 10, y: 8, to: 'edge', both: false },
  pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 2, xDist: 20, yDist: 15 }
}, o || {});

test('drill chamfer: each hole the drill program made gets a chamfer, centered on it', () => {
  const g = makeQuickCutGenerator(false);
  const drilled = g.generateDrillProgram(drillParams())
    .split('\n').filter(l => /^G0 X/.test(l)).map(l => l.match(/X(-?[\d.]+) Y(-?[\d.]+)/).slice(1).map(Number));
  const chamfer = drillParams({ bitDiameter: 4, toolNumber: 22, chamfer: { width: 0.5, angle: 90, holeDiameter: 5, cutDepth: 10, depthOfCut: 1 } });
  const plan = g.chamferPlanFor('drill', chamfer);
  const gcode = g.generateDrillProgram(chamfer);
  assert.match(gcode, /^\(QuickCut: Drill chamfer x 6\)/);
  assert.match(gcode, /^M6 T22/m);
  const centers = gcode.split('\n').filter(l => /^G0 X/.test(l)).map(l => l.match(/X(-?[\d.]+) Y(-?[\d.]+)/).slice(1).map(Number))
    .map(([x, y]) => [x - plan.pathRadius, y]);
  assert.equal(centers.length, 6);
  centers.forEach(([x, y], i) => {
    assert.ok(Math.abs(x - drilled[i][0]) < 2e-3 && Math.abs(y - drilled[i][1]) < 2e-3, `hole ${i}: ${x},${y} vs ${drilled[i]}`);
  });
  near(plan.tipOffset, 1); near(plan.pathRadius, 1.5);
});

test('drill chamfer: refused without a Hole Diameter, or wider than the V-bit', () => {
  const g = makeQuickCutGenerator(false);
  assert.match(g.generateDrillProgram(drillParams({ bitDiameter: 4, chamfer: { width: 0.5, angle: 90, holeDiameter: 0, cutDepth: 10, depthOfCut: 1 } })), /no Hole Diameter; nothing to cut/);
  assert.match(g.generateDrillProgram(drillParams({ bitDiameter: 4, chamfer: { width: 1.9, angle: 90, holeDiameter: 5, cutDepth: 10, depthOfCut: 1 } })), /wider than the V-bit reaches/);
  assert.equal(g.generateDrillProgram(drillParams({ chamfer: { width: 0, angle: 90, holeDiameter: 5 } })), g.generateDrillProgram(drillParams()));
});

// The XY moves of a program's laps (no Z), rounded.
function lapPoints(gcode) {
  const pts = [];
  for (const l of gcode.split('\n')) {
    if (/^G[123] X/.test(l) && !/Z/.test(l)) pts.push(l.replace(/ F\d+/, '').replace(/^G1 /, 'L ').trim().replace(/-?\d+\.\d+/g, (v) => (+v).toFixed(3)).replace(/-0\.000/g, '0.000'));
  }
  return pts;
}
const chamferOf = (o, c) => Object.assign({ bitDiameter: 12.7, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, origin: 'center',
  depth: 6, depthOfCut: 6, chamfer: Object.assign({ width: 1, angle: 90, cutDepth: 6, cutBit: 6.35, depthOfCut: 2 }, c || {}) }, o);

test('chamfers for the other shapes follow the shape\'s own cut path at the tip\'s inset, corners rounded by the cut bit inside', () => {
  const g = makeQuickCutGenerator(false);
  const cases = [
    ['polygon', 'generatePolygonProgram', { sides: 6, diameter: 40, startAngleDeg: 15, origin: 'back-right' }],
    ['rectangle', 'generateRectangleProgram', { kind: 'trapezoid', width: 50, topWidth: 30, height: 25, topAlign: 'center', cornerRadius: 3, startAngleDeg: 25 }],
    ['rectangle', 'generateRectangleProgram', { kind: 'triangle', triangle: { base: 40, left: 30, right: 30 }, cornerRadius: 2 }],
    ['rectangle', 'generateRectangleProgram', { kind: 'ellipse', width: 40, height: 24, startAngleDeg: 40 }],
    ['rectangle', 'generateRectangleProgram', { kind: 'arch', width: 30, height: 40, archRise: 10, archStyle: 'round' }],
    ['slot', 'generateSlotProgram', { slotType: 'straight', length: 40, width: 10, angleDeg: 20 }],
    ['slot', 'generateSlotProgram', { slotType: 'arc', arcMode: 'radius', radius: 30, startAngleDeg: 10, sweepDeg: 80, width: 16 }]
  ];
  for (const [shape, gen, o] of cases) for (const cutType of ['outer', 'inner']) {
    // Inside, a corner origin would move with the corners rounded for the comparison: centered.
    const origin = cutType === 'inner' ? 'center' : o.origin || 'center';
    const params = chamferOf({ ...o, origin, cutType, pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 1, xDist: 90, yDist: 0 } }, { cutDepth: 20 });
    const plan = g.chamferPlanFor(shape, params);
    const label = `${o.kind || shape} ${cutType}`;
    assert.ok(plan && plan.tipOffset > 0, label);
    const gcode = g[gen](params);
    assert.doesNotMatch(gcode, /WARNING|NaN/, label);
    assert.equal((gcode.match(/^\(Instance /gm) || []).length, 2, label);
    // The same shape cut with a bit twice the inset, no chamfer, one pass at the chamfer's depth, its
    // corners (inside) no tighter than the cut bit left them.
    const cornerRadius = cutType === 'inner' && 'cornerRadius' in o || cutType === 'inner' && shape !== 'slot' && o.kind !== 'ellipse' && o.kind !== 'star'
      ? Math.max(o.cornerRadius || 0, 6.35 / 2) : o.cornerRadius;
    const cut = g[gen]({ ...params, cornerRadius, chamfer: undefined, bitDiameter: 2 * plan.inset, depth: plan.deepest, depthOfCut: plan.deepest, cornerRelief: 'none' });
    assert.deepEqual(lapPoints(gcode).slice(-6), lapPoints(cut).slice(-6), label);
  }
});

test('a star\'s sharp corners, and a pointed arch\'s top, are rounded as the cut bit left them', () => {
  const g = makeQuickCutGenerator(false);
  const arcRadii = (gcode) => gcode.split('\n').filter(l => /^G[23]\b/.test(l) && !/Z/.test(l))
    .map(l => Math.round(Math.hypot(+/I(-?[\d.]+)/.exec(l)[1], +/J(-?[\d.]+)/.exec(l)[1]) * 1000) / 1000);
  for (const cutType of ['inner', 'outer']) for (const cutDepth of [0, 20]) {
    const star = chamferOf({ kind: 'star', sides: 5, diameter: 80, innerDiameter: 35, cutType }, { cutDepth, cutBit: 6.35 });
    const plan = g.chamferPlanFor('polygon', star);
    const gcode = g.generatePolygonProgram(star);
    assert.doesNotMatch(gcode, /WARNING|NaN/, cutType + ' ' + cutDepth);
    // Five corners rounded to the cut bit's radius less the inset (the tip follows the rounded wall).
    const rho = Math.round((3.175 - plan.inset) * 1000) / 1000;
    assert.equal(arcRadii(gcode).filter(r => Math.abs(r - rho) < 2e-3).length, 5, `${cutType} ${cutDepth}: ${arcRadii(gcode)}`);
  }
  // Inside a pointed arch, its top is rounded too.
  const arch = chamferOf({ kind: 'arch', width: 30, height: 40, archRise: 20, archStyle: 'pointed', cutType: 'inner' }, { cutDepth: 0, cutBit: 4 });
  const archCode = g.generateRectangleProgram(arch);
  assert.doesNotMatch(archCode, /WARNING|NaN/);
  const archRho = Math.round((2 - g.chamferPlanFor('rectangle', arch).inset) * 1000) / 1000;
  assert.ok(arcRadii(archCode).some(r => Math.abs(r - archRho) < 2e-3), String(arcRadii(archCode)));
  // A tip already past the cut bit's radius: nothing to round (the only arcs are the inner corners', at the inset).
  const deepStar = chamferOf({ kind: 'star', sides: 5, diameter: 80, innerDiameter: 35, cutType: 'inner' }, { cutDepth: 20, cutBit: 1 });
  const inset = g.chamferPlanFor('polygon', deepStar).inset;
  assert.deepEqual([...new Set(arcRadii(g.generatePolygonProgram(deepStar)))], [Math.round(inset * 1000) / 1000]);
});

test('how far each pocket\'s path can move in: a triangle\'s inradius, a hexagon\'s apothem, half a slot', () => {
  const g = makeQuickCutGenerator(false);
  const deep = { cutDepth: 100, width: 0.1, cutBit: 0.2 }, big = { bitDiameter: 60, cutType: 'inner' };
  const tri = g.chamferPlanFor('rectangle', chamferOf({ ...big, kind: 'triangle', triangle: { base: 3, left: 3, right: 3 } }, deep));
  assert.ok(Math.abs(tri.tipOffset - 3 / (2 * Math.sqrt(3))) < 0.01, String(tri.tipOffset));
  const hex = g.chamferPlanFor('polygon', chamferOf({ ...big, sides: 6, diameter: 1.8 }, deep));
  near(hex.tipOffset, 0.9 * Math.cos(Math.PI / 6));
  const slot = g.chamferPlanFor('slot', chamferOf({ ...big, slotType: 'straight', length: 40, width: 1.6 }, deep));
  near(slot.tipOffset, 0.8);
  // A slot the tip reaches the middle of: along its centre line and back.
  const mid = g.generateSlotProgram(chamferOf({ ...big, slotType: 'straight', length: 40, width: 1.6 }, deep));
  assert.doesNotMatch(mid, /WARNING|NaN/);
  assert.match(mid, /^G1 X19\.20000 Y0\.00000( F\d+)?$/m);
  assert.match(mid, /^G1 X-19\.20000 Y0\.00000( F\d+)?$/m);
});

test('a Centre line slot, or a shape that can\'t be drawn, refuses the chamfer', () => {
  const g = makeQuickCutGenerator(false);
  // A Center line slot is as wide as its Cut Bit: chamfered as an Inside slot that wide, refused without one.
  const center = g.generateSlotProgram(chamferOf({ slotType: 'straight', length: 40, width: 10, cutType: 'center' }, { cutBit: 6.35, cutDepth: 20 }));
  const inner = g.generateSlotProgram(chamferOf({ slotType: 'straight', length: 40, width: 6.35, cutType: 'inner' }, { cutBit: 6.35, cutDepth: 20 }));
  assert.doesNotMatch(center, /WARNING|NaN/);
  assert.deepEqual(lapPoints(center), lapPoints(inner));
  assert.match(g.generateSlotProgram(chamferOf({ slotType: 'straight', length: 40, width: 10, cutType: 'center' }, { cutBit: 0 })), /Center line slot: set the Cut Bit/);
  assert.match(g.generateRectangleProgram(chamferOf({ kind: 'triangle', triangle: { base: 40, left: 10, right: 10 }, cutType: 'outer' })), /WARNING: .*nothing to cut/);
  const star = g.generatePolygonProgram({ ...rectChamfer(), kind: 'star', sides: 5, diameter: 40, innerDiameter: 50 });
  assert.match(star, /inner diameter must be less than the diameter; nothing to cut/);
  assert.doesNotMatch(star, /^G[0123] [XYZ]/m);
});

test('keyhole chamfer: round the opening the keyhole bit left, the head and neck at the tip\'s inset, each keyhole where the program put it', () => {
  const g = makeQuickCutGenerator(false);
  const key = (o, c) => chamferOf(Object.assign({ slotLength: 15, startAngleDeg: 90, origin: 'hole' }, o),
    Object.assign({ cutDepth: 0, keyholeBit: 9.5, keyholeNeck: 4.75 }, c));
  const params = key({ pattern: { enabled: true, style: 'linear', xCount: 2, yCount: 1, xDist: 50, yDist: 0 } });
  const plan = g.chamferPlanFor('keyhole', params);
  assert.ok(plan.tipOffset > 0 && !plan.noKeyhole);
  const gcode = g.generateKeyholeProgram(params);
  assert.doesNotMatch(gcode, /WARNING|NaN/);
  assert.equal((gcode.match(/^\(Instance /gm) || []).length, 2);
  near(lowestZ(gcode), -Math.round(plan.deepest * 1000) / 1000);
  // Arcs round the head (centered on each plunge hole) and the neck's end, at the inset.
  const arcs = gcode.split('\n').filter(l => /^G3\b/.test(l) && !/Z/.test(l)).map(l => {
    const a = parseArc(l);
    return { r: Math.round(Math.hypot(a.i, a.j) * 1000) / 1000 };
  });
  const head = Math.round((4.75 - plan.inset) * 1000) / 1000, neck = Math.round((2.375 - plan.inset) * 1000) / 1000;
  assert.deepEqual([...new Set(arcs.map(a => a.r))].sort(), [head, neck].sort());
  assert.match(gcode, /^\(Origin: plunge hole center\)$/m);
  // The neck runs up +Y from the hole: its sides at x = ±(neck half width less the inset).
  assert.match(gcode, new RegExp('^G1 X' + neck.toFixed(3).replace('.', '\\.') + '\\d* Y15\\.000', 'm'));
  // A box origin places them as the keyhole program does with the keyhole bit.
  const corner = { origin: 'front-left' };
  const program = g.generateKeyholeProgram(keyholeBase({ ...corner, bitDiameter: 9.5, slotLength: 15 }));
  const hole = keyholeMoves(program).find(m => m.cmd === 'G1' && m.z === -8);
  // The head's arc: its center (where it starts, plus I J) is the plunge hole.
  const lines = g.generateKeyholeProgram(key(corner)).split('\n');
  const k = lines.findIndex(l => /^G3\b/.test(l) && Math.abs(Math.hypot(parseArc(l).i, parseArc(l).j) - head) < 2e-3);
  const from = parseXY(lines[k - 1], {}), a = parseArc(lines[k]);
  const at = { x: from.x + a.i, y: from.y + a.j };
  assert.ok(Math.hypot(at.x - hole.x, at.y - hole.y) < 0.01, JSON.stringify([at, hole]));
});

test('keyhole chamfer: refused without the keyhole bit, a short slot is just the head\'s circle', () => {
  const g = makeQuickCutGenerator(false);
  const key = (o, c) => chamferOf(Object.assign({ slotLength: 15, startAngleDeg: 0, origin: 'hole' }, o), Object.assign({ keyholeBit: 9.5, keyholeNeck: 4.75 }, c));
  assert.match(g.generateKeyholeProgram(key({}, { keyholeBit: 0 })), /WARNING: no Keyhole Bit.*nothing to cut/);
  assert.match(g.generateKeyholeProgram(key({}, { keyholeNeck: 9.5 })), /WARNING: no Keyhole Bit.*nothing to cut/);
  // Slot Length 3: the neck's end (to 3 + w) bulges past the head's circle (r), so the path reaches it.
  const bulge = g.generateKeyholeProgram(key({ slotLength: 3 }, { cutDepth: 0 }));
  const plan = g.chamferPlanFor('keyhole', key({ slotLength: 3 }, { cutDepth: 0 }));
  assert.doesNotMatch(bulge, /WARNING|NaN/);
  // The farthest any arc reaches along the slot (+X): its center (start plus I) plus its radius.
  let at = {}, far = -Infinity;
  for (const l of bulge.split('\n')) {
    if (/^G3 /.test(l)) { const a = parseArc(l); far = Math.max(far, at.x + a.i + Math.hypot(a.i, a.j)); }
    if (/^G[0-3] /.test(l)) at = parseXY(l, at);
  }
  assert.ok(Math.abs(far - (3 + 2.375 - plan.inset)) < 2e-3, 'neck end ' + far);
  const short = g.generateKeyholeProgram(key({ slotLength: 1 }));
  assert.doesNotMatch(short, /WARNING|NaN/);
  assert.doesNotMatch(short.replace(/^G1 [XY][^\n]*Z[^\n]*$/gm, ''), /^G1 X/m);
});

test('drill chamfer plunge: straight down at each hole\'s center until the cone meets the chamfer\'s edge, like a countersink', () => {
  const g = makeQuickCutGenerator(false);
  const drill = (c, o) => chamferOf(Object.assign({ depth: 10, pattern: { enabled: true, style: 'linear', xCount: 3, yCount: 1, xDist: 20, yDist: 0 } }, o),
    Object.assign({ cutDepth: 0, holeDiameter: 5, plunge: true, depthOfCut: 0.4 }, c));
  const gcode = g.generateDrillProgram(drill());
  assert.doesNotMatch(gcode, /WARNING|NaN/);
  assert.match(gcode, /^\(Plunged at each hole's center, like a countersink\)$/m);
  // 90°: the cone's edge at the surface is the hole's radius plus the chamfer, 3.5 down.
  near(lowestZ(gcode), -3.5);
  // No moves sideways below the surface: only plunges, in passes about a Depth of Cut apart (3 for a 1 mm deep chamfer).
  const below = gcode.split('\n').filter(l => /^G[123] /.test(l) && /Z-/.test(l));
  assert.ok(below.every(l => !/[XYIJ]/.test(l)), below.join(' | '));
  assert.equal(below.length, 3 * 3);
  // Each hole at its own center, as the lap chamfer and the drill program put it.
  const lap = g.generateDrillProgram(drill({ plunge: false }));
  const holes = (code) => code.split('\n').filter(l => /^\(Hole /.test(l));
  assert.deepEqual(holes(gcode), holes(lap));
  // A V-bit too small to reach past the chamfer, or holes not that deep, refuse it.
  assert.match(g.generateDrillProgram(drill({ holeDiameter: 10 }, { bitDiameter: 10 })), /WARNING: hole and chamfer wider than the V-bit reaches, to plunge/);
  assert.match(g.generateDrillProgram(drill({ cutDepth: 3 })), /WARNING: the plunge goes deeper than the cut/);
  assert.doesNotMatch(g.generateDrillProgram(drill({ cutDepth: 4 })), /WARNING/);
});

test('circle chamfer plunge: an Inside circle plunged at its center like a hole; never an Outside one', () => {
  const g = makeQuickCutGenerator(false);
  const circ = (o, c) => chamferOf(Object.assign({ diameter: 6, cutType: 'inner' }, o), Object.assign({ cutDepth: 0, plunge: true }, c));
  const gcode = g.generateCircleProgram(circ());
  assert.doesNotMatch(gcode, /WARNING|NaN/);
  assert.match(gcode, /^\(Plunged at its center, like a countersink\)$/m);
  near(lowestZ(gcode), -4);
  assert.ok(gcode.split('\n').filter(l => /^G[123] /.test(l) && /Z-/.test(l)).every(l => !/[XYIJ]/.test(l)));
  // The same as a 6 mm hole plunged on Drill.
  const drill = g.generateDrillProgram(chamferOf({ depth: 10 }, { cutDepth: 0, holeDiameter: 6, plunge: true }));
  assert.equal(lowestZ(drill), lowestZ(gcode));
  // Outside, Plunge is ignored: the lap round the part.
  const outer = g.generateCircleProgram(circ({ cutType: 'outer' }));
  assert.doesNotMatch(outer, /Plunged/);
  assert.match(outer, /^G3 /m);
});

test('cutter chamfer: along the kept piece\'s edge, outside it, out and back, placed as the cut', () => {
  const g = makeQuickCutGenerator(false);
  const cut = (o, c) => chamferOf(Object.assign({ axis: 'x', origin: 'front', targetSize: 100, cuttingLength: 200, depth: 19, depthOfCut: 5, cutDirection: 'conventional' }, o),
    Object.assign({ cutDepth: 0, cutBit: 6.35 }, c));
  const params = cut();
  const plan = g.chamferPlanFor('cutter', params);
  const gcode = g.generateCutterProgram(params);
  assert.doesNotMatch(gcode, /WARNING|NaN/);
  near(lowestZ(gcode), -Math.round(plan.deepest * 1000) / 1000);
  // The edge is at Y 100 (front origin, the piece toward +Y): the tip's path just past it, along X 0 to 200 and back.
  const y = (100 + plan.inset).toFixed(3).replace('.', '\\.') + '\\d*';
  assert.match(gcode, new RegExp('^G1 X200\\.000\\d* Y' + y, 'm'));
  assert.match(gcode, new RegExp('^G1 X0\\.000\\d* Y' + y, 'm'));
  // Back / right origins and the Y axis mirror it.
  assert.match(g.generateCutterProgram(cut({ origin: 'back' })), new RegExp('Y-' + y));
  assert.match(g.generateCutterProgram(cut({ axis: 'y', origin: 'left' })), new RegExp('^G1 X' + y + ' Y200\\.000', 'm'));
  // No Cut Bit (the slot's width): refused.
  assert.match(g.generateCutterProgram(cut({}, { cutBit: 0 })), /WARNING: no Cut Bit/);
});

// Cut Direction on the planer: Conventional / Climb cut every pass the
// same way, lifting between passes; Both Ways is the zigzag.
function planerCuts(gcode) {
  // Each cutting move with its start (the position before it), below Z0.
  const out = [];
  let x = 0, y = 0, z = 0;
  for (const raw of gcode.split('\n')) {
    const line = raw.replace(/;.*$/, '').replace(/\(.*?\)/g, '').trim();
    const g = /^G([0-3])\b/.exec(line);
    if (!g) continue;
    const w = (l) => { const m = new RegExp(l + '(-?[\\d.]+)').exec(line); return m ? +m[1] : null; };
    const nx = w('X') ?? x, ny = w('Y') ?? y, nz = w('Z') ?? z;
    if (g[1] !== '0' && z < 0 && nz < 0 && (nx !== x || ny !== y)) {
      const m = { x0: x, y0: y, x1: nx, y1: ny };
      // Arcs (the zigzag's rounded turnarounds) with their center.
      if (g[1] !== '1') Object.assign(m, { arc: g[1] === '2' ? 'cw' : 'ccw', cx: x + (w('I') || 0), cy: y + (w('J') || 0) });
      out.push(m);
    }
    x = nx; y = ny; z = nz;
  }
  return out;
}

test('planer conventional along Y: every pass runs -Y, lifting between passes', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({ overrun: 0, width: 20, height: 10, bitDiameter: 10, stepoverPct: 50, depth: 1, depthOfCut: 1, cutDirection: 'conventional' }));
  const passes = planerCuts(gcode).filter((m) => m.x0 === m.x1);
  // The first and last hang 5 mm (half the bit) over the 20 mm stock's
  // edges: centers at 0, 5, 10, 15, 20.
  assert.equal(passes.length, 5);
  for (const m of passes) assert.ok(m.y1 < m.y0, JSON.stringify(m));
  assert.match(gcode, /^\(Cut direction: conventional/m);
  // No stepover moves while cutting: each pass starts from a lift.
  assert.equal(planerCuts(gcode).filter((m) => m.y0 === m.y1).length, 0);
});

test('planer climb along X: every pass runs -X', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const gcode = gen(planerBase({ overrun: 0, width: 20, height: 10, bitDiameter: 10, stepoverPct: 50, depth: 1, depthOfCut: 1, pattern: 'zigzagX', cutDirection: 'climb' }));
  const passes = planerCuts(gcode).filter((m) => m.y0 === m.y1);
  assert.equal(passes.length, 3);
  for (const m of passes) assert.ok(m.x1 < m.x0, JSON.stringify(m));
});

test('planer both ways is the zigzag (unchanged by default)', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const a = gen(planerBase({ overrun: 0, width: 20, height: 10, bitDiameter: 10, stepoverPct: 50, depth: 1, depthOfCut: 1 }));
  const b = gen(planerBase({ overrun: 0, width: 20, height: 10, bitDiameter: 10, stepoverPct: 50, depth: 1, depthOfCut: 1, cutDirection: 'both' }));
  assert.equal(a, b);
  const dirs = planerCuts(a).filter((m) => m.x0 === m.x1).map((m) => Math.sign(m.y1 - m.y0));
  assert.deepEqual(dirs, [1, -1, 1, -1, 1]);
});

test('planer spiral from inside: plunges in the middle and ends at the corner, same path reversed', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const p = planerBase({ overrun: 0, width: 20, height: 10, bitDiameter: 6, stepoverPct: 50, depth: 1, depthOfCut: 1, pattern: 'spiral' });
  const out = planerCuts(gen(p)), inn = planerCuts(gen(Object.assign({}, p, { spiralFrom: 'inside' })));
  // Same segments, reversed: outside in starts with a lead in from clear of
  // the stock (X -3) to the lap's corner (X 0) and on; inside out ends at
  // the corner and leaves the same way, out to X -3.
  assert.equal(inn.length, out.length + 1);
  inn.slice(0, -1).forEach((m, i) => {
    const o = out[out.length - 1 - i];
    assert.deepEqual([m.x0, m.y0, m.x1, m.y1], [o.x1, o.y1, i === inn.length - 2 ? 0 : o.x0, o.y0]);
  });
  assert.equal(out[0].x0, -3);
  const last = inn[inn.length - 1];
  assert.deepEqual([last.x0, last.y0, last.x1, last.y1], [0, 0, -3, 0]);
});

test('planer wasteboard: zero is always the travel front-left corner, zones follow', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const base = {
    mode: 'wasteboard', width: 800, height: 600, pattern: 'zigzagY', stepoverPct: 40,
    depth: 0.5, depthOfCut: 0.5, bitDiameter: 6, feedRate: 2000, plungeFeedRate: 500,
    spindleRpm: 15000, spindleDelay: 1, travelMin: { x: -800, y: -600 },
    keepouts: [{ name: 'ATC', minX: -100, minY: -200, maxX: 0, maxY: 0 }]
  };
  const fl = gen(Object.assign({}, base, { origin: 'front-left' }));
  // Any other origin (a stale saved one, or the centre) is ignored.
  for (const o of ['back-right', 'center']) assert.equal(gen(Object.assign({}, base, { origin: o })), fl);
  // The zone in the machine's back-right corner lands at work X 700…800, Y 400…600.
  assert.match(fl, /Surfacing around the keepout in one continuous zigzag/);
  assert.ok(!/^G1 X7[5-9]\d\.\d+ Y5\d\d\./m.test(fl), 'never cuts inside the zone');
});

// ncSender refuses M3/M4 while a pen or drag knife is loaded and stops the
// job: their programs leave the spindle alone; other tools keep M3 / M5.
test('a pen or drag knife: no spindle start, wait or stop in any program', () => {
  const g = makeQuickCutGenerator(false);
  const programs = (extra) => [
    g.generateRectangleProgram(baseParams(extra)),
    g.generateRectangleClearingProgram(baseParams(Object.assign({ cutType: 'clearing', stepoverPct: 40 }, extra))),
    g.generateCircleProgram(circleBase(extra)),
    g.generatePolygonProgram(polygonBase(extra)),
    g.generateKeyholeProgram(keyholeBase(extra)),
    g.generateDrillProgram(drillBase(extra)),
    g.generateSlotProgram(slotBase(extra)),
    g.generatePlanerProgram(planerBase(extra)),
    g.generateJointerProgram(jointerBase(extra)),
    g.generateCutterProgram(cutterBase(extra)),
  ];
  for (const toolType of ['pen', 'drag-knife', 'Drag_Knife', 'drag knife']) {
    for (const gcode of programs({ toolType: toolType, spindleRpm: 15000, spindleDelay: 2 })) {
      const code = gcode.split('\n').map((l) => l.replace(/\(.*?\)|;.*$/g, '')).join('\n');
      assert.ok(!/\bM0?[345]\b/.test(code), toolType + ': spindle word in\n' + gcode.slice(0, 600));
      assert.ok(!/\bS\d/.test(code) && !/^G4 P2\b/m.test(code), toolType + ': S word or spindle wait');
      assert.ok(/\bG[123]\b/.test(code) && /\bM30\b/.test(code), toolType + ": still cuts and ends\n" + gcode.slice(0, 400));
      assert.match(gcode, /Spindle: off/);
    }
  }
  for (const toolType of ['', 'flat', 'v-bit', 'compression', undefined]) {
    for (const gcode of programs({ toolType: toolType })) {
      assert.match(gcode, /^M3 S\d+ ; Start spindle$/m);
      assert.match(gcode, /^M5 ; Stop spindle$/m);
    }
  }
  // Only the spindle lines differ from an end mill's program that also
  // goes straight down at each start
  const drop = (s) => s.split('\n').filter((l) => !/^(M3 |M5 |G4 P1 ; Wait|\(Feed Rate)/.test(l)).join('\n');
  assert.equal(drop(g.generateRectangleProgram(baseParams({ toolType: 'pen' }))), drop(g.generateRectangleProgram(baseParams({ straightIn: 'pen' }))));
  assert.equal(g.toolSpins({ toolType: 'pen' }), false);
  assert.equal(g.toolSpins({ toolType: 'penetrator' }), true);
});

// ncSender calls a pen's or drag knife's flute_length its Max plunge: how
// far below Z0 (the stock's top) the tip may go. Every program keeps to it.
test('a pen or drag knife never goes below its Max plunge (flute_length)', () => {
  const lowest = (gcode) => Math.min(0, ...gcode.split('\n')
    .filter((l) => !/^\s*\(/.test(l) && !/\bG53\b/.test(l))
    .flatMap((l) => [...l.replace(/;.*$|\(.*?\)/g, '').matchAll(/Z(-?\d*\.?\d+)/g)].map((m) => +m[1])));
  for (const imperial of [false, true]) {
    const g = makeQuickCutGenerator(imperial), u = imperial ? 1 / 25.4 : 1;
    const sz = (o) => Object.assign({}, o, imperial ? { width: 2, height: 1.2, diameter: 1.5, bitDiameter: 0.03, depth: 0.25, depthOfCut: 0.05, feedRate: 30, plungeFeedRate: 10 } : {});
    const programs = (extra) => [
      g.generateRectangleProgram(sz(baseParams(extra))),
      g.generateRectangleProgram(sz(baseParams(Object.assign({ tabs: { count: 4, width: imperial ? 0.2 : 5, height: imperial ? 0.1 : 2 } }, extra)))),
      g.generateCircleProgram(circleBase(extra)),
      g.generatePolygonProgram(polygonBase(extra)),
      g.generateKeyholeProgram(keyholeBase(extra)),
      g.generateDrillProgram(drillBase(Object.assign({ peckDepth: 1 }, extra))),
      g.generateSlotProgram(slotBase(extra)),
    ];
    const pen = { toolType: 'pen', toolMaxPlungeMm: 0.254 };
    for (const gcode of programs(pen)) assert.ok(lowest(gcode) >= -0.254 * u - 1e-9, 'below the Max plunge: ' + lowest(gcode) + '\n' + gcode.slice(0, 300));
    // The depth is capped before the passes are planned: one pass, at it
    const one = g.generateRectangleProgram(sz(baseParams(pen)));
    assert.equal(lowest(one).toFixed(imperial ? 4 : 3), (-0.254 * u).toFixed(imperial ? 4 : 3));
    // A drag knife too; no Max plunge: the depths as typed; other tools ignore it
    assert.ok(lowest(g.generateCircleProgram(circleBase({ toolType: 'drag-knife', toolMaxPlungeMm: 0.254 }))) >= -0.254 * u - 1e-9);
    assert.ok(lowest(g.generateRectangleProgram(sz(baseParams({ toolType: 'pen' })))) < -0.254 * u * 2);
    assert.equal(g.generateRectangleProgram(sz(baseParams({ toolType: 'flat', toolMaxPlungeMm: 0.254 }))), g.generateRectangleProgram(sz(baseParams())));
  }
  assert.equal(makeQuickCutGenerator(true).penMaxPlunge({ toolType: 'pen', toolMaxPlungeMm: 0.254 }), 0.01);
});

// The Pi on 2026-11-23: G54 X0 Y0 at machine X2 Y2 (homing's pull-off), a
// 49.212 mm bit and a tool-rack zone in the back right. Made for the
// corner, the bit's edge reached 2 mm into the zone and past the travel.
test('planer wasteboard: made from where X0 Y0 really is, the bit stays in the travel and 3 mm off zones', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial).generatePlanerProgram;
    const k = imperial ? 1 / 25.4 : 1, gap = imperial ? 0.125 : 3;
    const rd = v => +v.toFixed(imperial ? 4 : 3);   // as the dialog rounds them
    const zone = { name: 'RCATC', minX: rd(638.379 * k), minY: rd(714.651 * k), maxX: rd(811.995 * k), maxY: rd(1230 * k) };
    const wo = { x: rd(2 * k), y: rd(2 * k) }, d = rd(49.212 * k), r = d / 2;
    for (const pattern of ['zigzagX', 'zigzagY', 'spiral']) {
      const params = {
        mode: 'wasteboard', width: rd(812 * k), height: rd(1230 * k), pattern, stepoverPct: 40,
        depth: rd(1 * k), depthOfCut: 1 * k, bitDiameter: d, feedRate: 4000 * k, plungeFeedRate: 1200 * k,
        spindleRpm: 15000, spindleDelay: 3, travelMin: { x: 0, y: 0 }, workOrigin: wo, keepouts: [zone]
      };
      const g = gen(params);
      assert.match(g, /^\(Made for X0 Y0 at machine X [\d.]+, Y [\d.]+(mm|inch): keep it there\)$/m);
      assert.ok(!/Set G54 X0\/Y0 at the front-left/.test(g));
      g.split('\n').forEach(l => assert.ok(l.length <= 79 || !/^\((Made|Cuts|Keepout|  kept)/.test(l), l));
      // Every cutting move, in machine coordinates: the bit inside the
      // travel, and its edge the gap clear of the zone.
      let x = null, y = null, cuts = 0;
      for (const line of g.split('\n')) {
        if (/^G53|^\(/.test(line)) continue;
        const mx = /X(-?[\d.]+)/.exec(line), my = /Y(-?[\d.]+)/.exec(line);
        const nx = mx ? +mx[1] : x, ny = my ? +my[1] : y;
        if (/^G1/.test(line) && (mx || my)) {
          cuts++;
          const x0 = Math.min(x, nx) + wo.x, x1 = Math.max(x, nx) + wo.x, y0 = Math.min(y, ny) + wo.y, y1 = Math.max(y, ny) + wo.y;
          assert.ok(x0 - r > -1e-3 && y0 - r > -1e-3 && x1 + r < 812 * k + 1e-3 && y1 + r < 1230 * k + 1e-3, `${pattern} ${line} leaves the travel`);
          const inside = x1 + r > zone.minX - gap + 1e-3 && y1 + r > zone.minY - gap + 1e-3;
          assert.ok(!inside, `${pattern} ${imperial ? 'in' : 'mm'}: ${line} comes within ${gap} of the zone`);
        }
        x = nx; y = ny;
      }
      assert.ok(cuts > 10);
      // Without the origin, X0 Y0 is taken as the travel's corner, as before.
      const old = gen(Object.assign({}, params, { workOrigin: null }));
      assert.match(old, /Set G54 X0\/Y0 at the front-left corner/);
      assert.equal(gen(Object.assign({}, params, { workOrigin: { x: 0, y: 0 } })).replace(/^\((Made|Cuts)[^\n]*\n/gm, ''),
        old.replace(/^\(Set G54[^\n]*\n/m, ''));
    }
  }
});

// The Pi, 2026-11-23: a 2" bit surfacing MDF burned where the zigzag turned
// around (square corners: the machine all but stops there), and the first
// pass, cutting the full bit width, loaded the spindle hardest.
test('planer zigzag turnarounds are rounded: tangent everywhere, true arcs, no farther than before', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  for (const pattern of ['zigzagX', 'zigzagY']) for (const [w, h, d, so] of [[812, 1230, 49.212, 40], [100, 80, 6, 50], [60, 41, 6, 33], [40, 30, 10, 90]]) {
    const p = planerBase({ mode: 'wasteboard', overrun: 0, width: w, height: h, pattern, bitDiameter: d, stepoverPct: so, depth: 1, depthOfCut: 1 });
    const cuts = planerCuts(gen(p));
    const dirAt = (m, end) => {
      if (!m.arc) { const l = Math.hypot(m.x1 - m.x0, m.y1 - m.y0); return [(m.x1 - m.x0) / l, (m.y1 - m.y0) / l]; }
      const [px, py] = end ? [m.x1, m.y1] : [m.x0, m.y0], rx = px - m.cx, ry = py - m.cy, rl = Math.hypot(rx, ry);
      return m.arc === 'ccw' ? [-ry / rl, rx / rl] : [ry / rl, -rx / rl];
    };
    let arcs = 0;
    cuts.forEach((m, i) => {
      if (m.arc) {
        arcs++;
        const r0 = Math.hypot(m.x0 - m.cx, m.y0 - m.cy), r1 = Math.hypot(m.x1 - m.cx, m.y1 - m.cy);
        assert.ok(Math.abs(r0 - r1) < 0.002 && r0 <= Math.min(d * so / 100 / 4, 2) + 0.002, `${pattern} arc radius ${r0} ${r1}`);
      }
      const n = cuts[i + 1];
      if (!n || Math.hypot(n.x0 - m.x1, n.y0 - m.y1) > 1e-6) return;
      const a = dirAt(m, true), b = dirAt(n, false);
      // Within a lap no square corner is left: each move leaves the way the last one arrived.
      assert.ok(a[0] * b[0] + a[1] * b[1] > 0.999, `${pattern} ${w}x${h} corner at ${m.x1},${m.y1}`);
    });
    assert.ok(arcs > 0, 'has arcs');
    // Reaches the same rectangle as before, and no farther.
    const xs = cuts.flatMap(m => [m.x0, m.x1]), ys = cuts.flatMap(m => [m.y0, m.y1]), r = d / 2;
    assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)].map(v => +v.toFixed(3)), [r, w - r, r, h - r].map(v => +v.toFixed(3)));
  }
});

test('planer: the first pass of each lap, cutting the full bit width, runs at 70% feed', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  // On stock the first pass hangs over the edge and takes a stepover: full feed.
  for (const [pattern, cutDirection] of [['zigzagX', 'both'], ['zigzagY', 'both'], ['zigzagX', 'climb'], ['spiral', 'both']]) {
    const g = gen(planerBase({ mode: 'depth', overrun: 0, width: 200, height: 100, pattern, cutDirection, bitDiameter: 20, stepoverPct: 40, depth: 2, depthOfCut: 1, feedRate: 7500 }));
    assert.ok(!/First pass at/.test(g) && !/F5250/.test(g), pattern);
  }
  // Wasteboard has nothing past the travel to hang over.
  for (const [pattern, cutDirection] of [['zigzagX', 'both'], ['zigzagY', 'both'], ['zigzagX', 'climb'], ['spiral', 'both']]) {
    const g = gen(planerBase({ mode: 'wasteboard', overrun: 0, width: 200, height: 100, pattern, cutDirection, bitDiameter: 20, stepoverPct: 40, depth: 2, depthOfCut: 1, feedRate: 7500 }));
    assert.match(g, /^\(First pass at 70% feed \[5250mm\/min\]: it cuts the full bit width\)$/m);
    // Per depth: the first cutting move(s) at 5250, then 7500.
    const passes = g.split('(Pass Z').slice(1);
    assert.equal(passes.length, 2);
    for (const pass of passes) {
      const feeds = pass.split('\n').filter(l => /^G[123] .*[XY]/.test(l)).map(l => +/F([\d.]+)/.exec(l)[1]);
      assert.equal(feeds[0], 5250, pattern);
      assert.ok(feeds.slice(-3).every(f => f === 7500), pattern);
      assert.ok(feeds.filter(f => f === 5250).length <= 4, pattern);
    }
  }
  // A stepover of 70% or more is near full width anyway: no change.
  const wide = gen(planerBase({ mode: 'wasteboard', overrun: 0, width: 200, height: 100, bitDiameter: 20, stepoverPct: 75, depth: 1, depthOfCut: 1, feedRate: 7500 }));
  assert.ok(!/First pass at/.test(wide) && !/F5250/.test(wide));
});

// Around a keepout at an edge or a corner, Wasteboard runs one continuous
// zigzag (each pass stops short of the zone) instead of separate areas
// with a lift, a move and a plunge between them. Simulated: the bit stays
// the gap clear of every zone and surfaces everything it could reach.
test('planer wasteboard: one continuous zigzag around edge and corner zones, safe and complete', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const W = 200, H = 150, d = 10, R = d / 2, gap = 3;
  const cases = [
    // Continuous for: [zigzagX, zigzagY]. A notch in the back edge splits
    // passes along X in two, so those cut it in areas.
    ['corner', [{ name: 'A', minX: 140, minY: 100, maxX: 200, maxY: 150 }], [true, true]],
    ['back edge', [{ name: 'A', minX: 60, minY: 120, maxX: 110, maxY: 150 }], [false, true]],
    ['two corners', [{ name: 'A', minX: 150, minY: 110, maxX: 200, maxY: 150 }, { name: 'B', minX: 0, minY: 0, maxX: 30, maxY: 40 }], [true, true]],
    ['middle', [{ name: 'A', minX: 80, minY: 60, maxX: 120, maxY: 90 }], [false, false]]
  ];
  for (const [name, zones, both] of cases) for (const pattern of ['zigzagX', 'zigzagY']) {
    const continuous = both[pattern === 'zigzagX' ? 0 : 1];
    const g = gen(planerBase({ mode: 'wasteboard', overrun: 0, width: W, height: H, pattern, bitDiameter: d, stepoverPct: 40, depth: 1, depthOfCut: 1, keepouts: zones }));
    assert.equal(/one continuous zigzag/.test(g), continuous, `${name} ${pattern}`);
    if (continuous) assert.equal((g.match(/^G1 Z-1\.000/gm) || []).length, 1, `${name} ${pattern}: one plunge`);
    // Sample every cutting move (arcs too) every 0.25 mm.
    const pts = [];
    for (const m of planerCuts(g)) {
      if (!m.arc) {
        const n = Math.max(1, Math.ceil(Math.hypot(m.x1 - m.x0, m.y1 - m.y0) / 0.25));
        for (let i = 0; i <= n; i++) pts.push([m.x0 + (m.x1 - m.x0) * i / n, m.y0 + (m.y1 - m.y0) * i / n]);
      } else {
        const r = Math.hypot(m.x0 - m.cx, m.y0 - m.cy), a0 = Math.atan2(m.y0 - m.cy, m.x0 - m.cx);
        let da = Math.atan2(m.y1 - m.cy, m.x1 - m.cx) - a0;
        if (m.arc === 'ccw' && da < 0) da += 2 * Math.PI;
        if (m.arc === 'cw' && da > 0) da -= 2 * Math.PI;
        for (let i = 0; i <= 16; i++) pts.push([m.cx + r * Math.cos(a0 + da * i / 16), m.cy + r * Math.sin(a0 + da * i / 16)]);
      }
    }
    // Safe: no bit center inside any zone grown by the radius plus the gap.
    for (const [x, y] of pts) for (const z of zones) {
      assert.ok(!(x > z.minX - R - gap + 1e-3 && x < z.maxX + R + gap - 1e-3 && y > z.minY - R - gap + 1e-3 && y < z.maxY + R + gap - 1e-3), `${name} ${pattern}: ${x},${y} too near ${z.name}`);
    }
    // Complete: every point the bit could reach (within R of an allowed
    // center: inside the travel inset, outside every grown zone) is cut,
    // less the zigzag's own scallop along the row ends.
    const allowed = (x, y) => x >= R - 1e-9 && x <= W - R + 1e-9 && y >= R - 1e-9 && y <= H - R + 1e-9 &&
      zones.every(z => !(x > z.minX - R - gap && x < z.maxX + R + gap && y > z.minY - R - gap && y < z.maxY + R + gap));
    // The scallop between pass ends, plus the rounded turns' radius (Wasteboard: 2 mm at most).
    const tol = (d * 0.4 / 2) ** 2 / (2 * R) + Math.min(d * 0.4 / 4, 2) + 0.1;
    const grid = new Map();
    for (const p of pts) { const k = Math.floor(p[0] / 4) + ',' + Math.floor(p[1] / 4); (grid.get(k) || grid.set(k, []).get(k)).push(p); }
    const covered = (x, y) => {
      for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) for (const p of grid.get((Math.floor(x / 4) + i) + ',' + (Math.floor(y / 4) + j)) || []) if (Math.hypot(p[0] - x, p[1] - y) <= R + 1e-6) return true;
      return false;
    };
    let missed = 0;
    for (let x = 0.5; x < W; x += 1) for (let y = 0.5; y < H; y += 1) {
      // Reachable with margin: an allowed center within R - tol of it.
      let reach = false;
      for (let a = 0; a < 16 && !reach; a++) for (const rr of [0, (R - tol) / 2, R - tol]) {
        if (allowed(x + rr * Math.cos(a * Math.PI / 8), y + rr * Math.sin(a * Math.PI / 8))) { reach = true; break; }
      }
      if (reach && !covered(x, y)) missed++;
    }
    assert.equal(missed, 0, `${name} ${pattern}: ${missed} spots left uncut`);
  }
});

test('planer wasteboard Bit Edge Past Travel: the center reaches the travel edge, never past it', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial).generatePlanerProgram;
    const k = imperial ? 1 / 25.4 : 1, r4 = (v) => Math.round(v * 1e4) / 1e4;
    // The Pi: 812 x 1230 travel from machine 0, X0 Y0 at the homing pull-off.
    const W = r4(812 * k), H = r4(1230 * k), wo = { x: r4(2 * k), y: r4(2 * k) }, bit = r4(49.2125 * k);
    const zone = { name: 'RCATC', minX: r4(625 * k), minY: r4(725 * k), maxX: W, maxY: H };
    for (const pattern of ['zigzagY', 'zigzagX', 'spiral']) {
      for (const cutDirection of ['both', 'conventional']) {
        for (const keepouts of [[], [zone]]) {
          const p = planerBase({ mode: 'wasteboard', width: W, height: H, pattern, cutDirection, bitDiameter: bit, stepoverPct: 54,
            travelMin: { x: 0, y: 0 }, workOrigin: wo, keepouts, pastTravel: true });
          const g = gen(p), what = `${imperial ? 'in' : 'mm'} ${pattern} ${cutDirection} zones ${keepouts.length}`;
          assert.match(g, new RegExp('^\\(Bit center to the travel\'s edge: its edge cuts up to ' + (bit / 2).toFixed(2).slice(0, -1) + '\\d+' + (imperial ? 'inch' : 'mm') + ' past it\\)$', 'm'), what);
          // Every XY the program goes to (rapids too), in machine coordinates.
          let x = 0, y = 0, lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
          for (const raw of g.split('\n')) {
            const line = raw.replace(/\(.*?\)/g, '');
            if (!/^G[0-3]\b/.test(line) || /G53/.test(line)) continue;
            const mx = /X(-?[\d.]+)/.exec(line), my = /Y(-?[\d.]+)/.exec(line);
            if (mx) x = +mx[1]; if (my) y = +my[1];
            if (!mx && !my) continue;
            const X = x + wo.x, Y = y + wo.y;
            assert.ok(X >= 0 && X <= W && Y >= 0 && Y <= H, `${what}: ${X},${Y} is past the travel`);
            lo = [Math.min(lo[0], X), Math.min(lo[1], Y)]; hi = [Math.max(hi[0], X), Math.max(hi[1], Y)];
          }
          // It reaches each edge it can (the back right is the zone's).
          const near = imperial ? 0.003 : 0.02;
          assert.ok(lo[0] < near && lo[1] < near, `${what}: low ${lo}`);
          if (!keepouts.length) assert.ok(hi[0] > W - near && hi[1] > H - near, `${what}: high ${hi}`);
          // Zones are still kept clear by the bit radius and the gap.
          // (less the output's rounding: 3 decimals, 4 in inches)
          const R = bit / 2 + (imperial ? 0.125 - 0.00005 : 3 - 0.0005);
          for (const m of planerCuts(g)) for (const [px, py] of [[m.x0, m.y0], [m.x1, m.y1]]) {
            for (const z of keepouts) {
              const X = px + wo.x, Y = py + wo.y;
              assert.ok(!(X > z.minX - R && X < z.maxX + R && Y > z.minY - R && Y < z.maxY + R), `${what}: cut at ${X},${Y} near ${z.name}`);
            }
          }
          // Off, the bit's edge stays inside, as before.
          const off = gen(Object.assign({}, p, { pastTravel: false }));
          assert.ok(!/Bit center to the travel/.test(off));
          assert.notEqual(off, g);
        }
      }
    }
  }
});

test('planer header lines stay within 79 characters, keepout lines included', () => {
  for (const imperial of [false, true]) {
    const gen = makeQuickCutGenerator(imperial).generatePlanerProgram, k = imperial ? 1 / 25.4 : 1, r4 = (v) => Math.round(v * 1e4) / 1e4;
    const zone = { name: 'RCATC tool rack', minX: r4(625.123 * k), minY: r4(725.456 * k), maxX: r4(811.995 * k), maxY: r4(1230 * k) };
    const off = { name: 'Clamp at the far end', minX: r4(-812.5 * k), minY: r4(-1230.25 * k), maxX: r4(-690.75 * k), maxY: r4(-700.125 * k) };
    const g = gen(planerBase({ mode: 'wasteboard', width: r4(812 * k), height: r4(1230 * k), bitDiameter: r4(49.2125 * k), stepoverPct: 54,
      travelMin: { x: 0, y: 0 }, workOrigin: { x: r4(2.0004 * k), y: r4(2.0004 * k) }, keepouts: [zone, off], pastTravel: true }));
    for (const line of g.split('\n')) assert.ok(line.length <= 79, `${imperial ? 'in' : 'mm'}: ${line.length}: ${line}`);
  }
});

test('planer full-width cuts run at the first-pass feed: an inside-out spiral\'s first lap, a zigzag run-out past a zone', () => {
  const gen = makeQuickCutGenerator(false).generatePlanerProgram;
  const sp = planerCuts(gen(planerBase({ pattern: 'spiral', spiralFrom: 'inside', overrun: 0, width: 100, height: 80, bitDiameter: 10, stepoverPct: 40, depth: 1, depthOfCut: 1 })));
  const feeds = gen(planerBase({ pattern: 'spiral', spiralFrom: 'inside', overrun: 0, width: 100, height: 80, bitDiameter: 10, stepoverPct: 40, depth: 1, depthOfCut: 1 }))
    .split('\n').filter((l) => /^G1 X/.test(l)).map((l) => +/F([\d.]+)/.exec(l)[1]);
  assert.ok(sp.length > 8);
  assert.deepEqual(feeds.slice(0, 4), [1050, 1050, 1050, 1050]);
  assert.ok(feeds.slice(4).every((f) => f === 1500));
  // A zone on the front edge, along Y: the first full row after the short
  // ones runs out past their end at the first-pass feed.
  const g = gen(planerBase({ mode: 'wasteboard', width: 300, height: 200, bitDiameter: 10, stepoverPct: 40, depth: 1, depthOfCut: 1,
    travelMin: { x: 0, y: 0 }, keepouts: [{ name: 'Z', minX: 100, minY: 0, maxX: 150, maxY: 40 }] }));
  assert.match(g, /one continuous zigzag/);
  const lines = g.split('\n'), slow = lines.filter((l) => /^G1 /.test(l) && / F1050$/.test(l));
  assert.ok(slow.length >= 2, slow.join('\n'));
});

// Hops under Safe Z / the top of Z travel (hopLimited): with Z0 close under
// it, a 5 mm hop ran past the soft limit (ALARM:2).
const zWords = (g) => g.split('\n').filter(l => !/^\s*\(/.test(l) && !/\bG53\b/.test(l))
  .map(l => /Z(-?\d*\.?\d+)/.exec(l.split(/[;(]/)[0])).filter(Boolean).map(m => +m[1]);
const hopCases = [
  ['rectangle', 'generateRectangleProgram', () => baseParams()],
  ['circle', 'generateCircleProgram', () => circleBase()],
  ['planer', 'generatePlanerProgram', () => planerBase()],
  ['jointer', 'generateJointerProgram', () => jointerBase()],
  ['cutter', 'generateCutterProgram', () => cutterBase()],
  ['keyhole', 'generateKeyholeProgram', () => keyholeBase()],
  ['drill', 'generateDrillProgram', () => drillBase()],
  ['drill pecks', 'generateDrillProgram', () => drillBase({ peckDepth: 2 })]
];
for (const [name, fn, params] of hopCases) {
  test(`${name}: no Z above the hop ceiling, nothing below it changed`, () => {
    const g = makeQuickCutGenerator(false);
    const plain = g[fn](params()), capped = g[fn]({ ...params(), hopCeilingMm: 0.8 });
    assert.ok(Math.max(...zWords(plain)) > 0.8, 'the case needs a hop above 0.8');
    assert.ok(Math.max(...zWords(capped)) <= 0.8 + 1e-9);
    assert.match(capped, /^\(Hops lowered to Z0\.800, under Safe Z or the Z travel\)$/m);
    const a = plain.split('\n'), b = capped.split('\n').filter(l => !/^\(Hops lowered/.test(l));
    assert.equal(a.length, b.length);
    a.forEach((l, i) => { if (l !== b[i]) assert.match(l, /Z/, l); });
    // A high ceiling changes nothing; so does none.
    assert.equal(g[fn]({ ...params(), hopCeilingMm: 50 }), plain);
    assert.equal(g[fn]({ ...params(), hopCeilingMm: null }), plain);
  });
}

test('the user\'s circle: Z0 1.8 mm under the top, Safe Z machine -1: hops at 0.8', () => {
  const g = makeQuickCutGenerator(false);
  const p = { ...circleBase({ diameter: 13.4, bitDiameter: 6.35, depth: 1.25, depthOfCut: 0.5, cutType: 'inner' }), safeZHeightMm: -1, hopCeilingMm: -1 - -1.8 };
  const out = g.generateCircleProgram(p);
  assert.deepEqual([...new Set(out.split('\n').filter(l => /^G0 Z/.test(l)))], ['G0 Z0.800']);
  assert.match(out, /^G53 G0 Z-1\.000 ; Move to safe Z$/m);
  assert.ok(out.split('\n').every(l => l.length <= 79 && /^[\x20-\x7e]*$/.test(l)));
});

test('too little room over the stock: the program is left as is, with a warning', () => {
  const g = makeQuickCutGenerator(false);
  const plain = g.generateCircleProgram(circleBase());
  const out = g.generateCircleProgram({ ...circleBase(), hopCeilingMm: 0.3 });
  assert.match(out, /^\(WARNING: only Z0\.300 above Z0 under Safe Z or the Z travel\)$/m);
  assert.equal(out.split('\n').filter(l => !/^\(WARNING: only/.test(l)).join('\n'), plain);
  assert.match(g.generateCircleProgram({ ...circleBase(), hopCeilingMm: 0.5 }), /^\(Hops lowered to Z0\.500/m);
});

test('inches: the ceiling converts and rounds down', () => {
  const g = makeQuickCutGenerator(true);
  const p = { ...circleBase({ diameter: 1, bitDiameter: 0.25, depth: 0.1, depthOfCut: 0.05 }) };
  const out = g.generateCircleProgram({ ...p, hopCeilingMm: 0.8 });
  assert.match(out, /^\(Hops lowered to Z0\.0314,/m);
  assert.ok(Math.max(...zWords(out)) <= 0.0314 + 1e-9);
  assert.match(g.generateCircleProgram({ ...p, hopCeilingMm: 0.4 }), /^\(WARNING: only Z0\.0157/m);
});

test('the Planer\'s thickness mode: the stock\'s top is the Starting Thickness', () => {
  const g = makeQuickCutGenerator(false);
  const p = planerBase({ mode: 'thickness', startingThickness: 20, depth: 1, depthOfCut: 0.5 });
  assert.match(g.generatePlanerProgram({ ...p, hopCeilingMm: 20.3 }), /^\(WARNING: only Z20\.300/m);
  const out = g.generatePlanerProgram({ ...p, hopCeilingMm: 21 });
  assert.match(out, /^\(Hops lowered to Z21\.000/m);
  assert.ok(Math.max(...zWords(out)) <= 21 + 1e-9);
});

test('config.html carries the same hopLimited as lib/quickcut-gcode.cjs', () => {
  const fs = require('node:fs'), path = require('node:path');
  const body = (src, name) => {
    const start = src.indexOf('function ' + name + '(');
    let i = src.indexOf('{', start), depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) break;
    }
    return src.slice(start, i + 1).split('\n').map(l => l.trim()).join('\n');
  };
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'quickcut-gcode.cjs'), 'utf8');
  assert.ok(html.indexOf('function hopLimited(') >= 0);
  assert.equal(body(html, 'hopLimited'), body(lib, 'hopLimited'));
  assert.match(html, /var hopMinClear = isImperial \? 0\.02 : 0\.5;/);
  assert.match(html, /api\[k\] = hopLimited\(penLimited\(api\[k\]\)\)/);
});

test('hops are lowered only for the loaded tool: another tool\'s length isn\'t known', () => {
  const g = makeQuickCutGenerator(false);
  const p = (o) => ({ ...circleBase(), hopCeilingMm: 0.8, ...o });
  const plain = g.generateCircleProgram(p({ toolNumber: 5, hopCeilingMm: undefined }));
  const other = g.generateCircleProgram(p({ toolNumber: 5, hopTool: 1 }));
  assert.match(other, /^\(WARNING: hops not lowered to Z0\.800: T5 not loaded, length unknown\)$/m);
  assert.equal(other.split('\n').filter(l => !/^\(WARNING: hops not/.test(l)).join('\n'), plain);
  assert.match(g.generateCircleProgram(p({ toolNumber: 5, hopTool: 0 })), /^\(WARNING: hops not lowered/m);
  assert.match(g.generateCircleProgram(p({ toolNumber: 1, hopTool: 1 })), /^\(Hops lowered to Z0\.800/m);
  assert.match(g.generateCircleProgram(p({ toolNumber: 0, hopTool: 3 })), /^\(Hops lowered to Z0\.800/m);
  assert.equal(g.generateCircleProgram(p({ toolNumber: 5, hopTool: 1, hopCeilingMm: 50 })), plain);
});

test('machine-coordinate lines are left alone under a low ceiling', () => {
  const g = makeQuickCutGenerator(false);
  const out = g.generateCircleProgram({ ...circleBase(), safeZHeightMm: 3, hopCeilingMm: 0.8 });
  assert.match(out, /^G53 G0 Z3\.000 ; Move to safe Z$/m);
  assert.match(out, /^G53 G0 Z3\.000 ; Return to safe Z$/m);
});

// A narrow hole's helix (radius under half the bit's) comes down at the
// Plunge Rate, at the speed the machine reaches on that small circle.
const helixZRate = (g) => {
  let z = null, x = null, y = null, rate = [];
  for (const l of g.split('\n')) {
    const w = (k) => { const m = new RegExp('(?:^|\\s)' + k + '(-?[\\d.]+)').exec(l.split(/[;(]/)[0]); return m ? +m[1] : null; };
    const nz = w('Z'), nx = w('X'), ny = w('Y'), f = w('F');
    if (/^G[23] /.test(l) && nz != null && nz < z) {
      const r = Math.hypot(w('I') || 0, w('J') || 0), len = Math.PI * r, dz = z - nz;
      rate.push(f * dz / Math.hypot(len, dz));
    }
    if (nz != null) z = nz; if (nx != null) x = nx; if (ny != null) y = ny;
  }
  return rate;
};
test('a narrow hole\'s helix descends at the Plunge Rate; a wide one keeps the 5 degree ramp', () => {
  const g = makeQuickCutGenerator(false);
  const p = { bitDiameter: 12.7, feedRate: 4000, plungeFeedRate: 300, spindleRpm: 13100, spindleDelay: 0, depth: 10, depthOfCut: 1, origin: 'center', cutType: 'inner' };
  const narrow = g.generateCircleProgram({ ...p, diameter: 13.4, machineAccelMm: 700 });
  const zr = helixZRate(narrow);
  assert.ok(zr.length > 0);
  zr.forEach(v => assert.ok(Math.abs(v - 300) < 15, 'Z rate ' + v));
  // Before: 5 degrees at F4000 on a 0.35 mm circle (about 940 mm/min there): 80 mm/min down.
  const turns = (narrow.match(/^G3 .*Z/gm) || []).length / 2;
  assert.ok(turns < 30, 'turns ' + turns);
  // A wide hole: unchanged 5 degree ramp at the feed.
  const wide = g.generateCircleProgram({ ...p, diameter: 30, machineAccelMm: 700 });
  assert.match(wide, /^G3 .* F4000$/m);
  assert.doesNotMatch(wide, /WARNING/);
});
test('a narrow hole steeper than 45 degrees plunges, with a lap at each depth', () => {
  const g = makeQuickCutGenerator(false);
  const p = { bitDiameter: 12.7, feedRate: 4000, plungeFeedRate: 2000, spindleRpm: 13100, spindleDelay: 0, depth: 3, depthOfCut: 1, origin: 'center', cutType: 'inner', diameter: 13.4, machineAccelMm: 700 };
  const out = g.generateCircleProgram(p);
  assert.deepEqual(out.match(/^G1 Z-[\d.]+ F2000$/gm), ['G1 Z-1.000 F2000', 'G1 Z-2.000 F2000', 'G1 Z-3.000 F2000']);
  assert.equal((out.match(/^G3 X-?[\d.]+ Y-?[\d.]+ I-?[\d.]+ J0 F4000$/gm) || []).length, 3);
  assert.doesNotMatch(out, /^G3 .*Z/m);
});
test('a compression or down-cut bit keeps the 5 degree ramp in a narrow hole, with a warning', () => {
  const g = makeQuickCutGenerator(false);
  const p = { bitDiameter: 12.7, feedRate: 4000, plungeFeedRate: 2000, spindleRpm: 13100, spindleDelay: 0, depth: 3, depthOfCut: 1, origin: 'center', cutType: 'inner', diameter: 13.4, machineAccelMm: 700 };
  const plain = g.generateCircleProgram({ ...p, plungeFeedRate: 1e-9 });
  for (const [cut, word] of [['compression', 'compression'], ['down', 'down-cut']]) {
    const out = g.generateCircleProgram({ ...p, bitCut: cut });
    assert.match(out, new RegExp('^\\(WARNING: ' + word + ' bit in a narrow hole: chips pack, 5 deg ramp\\)$', 'm'));
    assert.doesNotMatch(out, /^G1 Z-1\.000/m);
    assert.ok(out.split('\n').every(l => l.length <= 79));
  }
  // Wide holes say nothing.
  assert.doesNotMatch(g.generateCircleProgram({ ...p, diameter: 30, bitCut: 'down' }), /WARNING/);
  assert.ok(plain.length > 0);
});
test('config.html carries the same narrow-hole helix code as lib/quickcut-gcode.cjs', () => {
  const fs = require('node:fs'), path = require('node:path');
  const body = (src, name) => {
    const start = src.indexOf('function ' + name + '(');
    let i = src.indexOf('{', start), depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) break;
    }
    return src.slice(start, i + 1).split('\n').map(l => l.trim()).join('\n');
  };
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'quickcut-gcode.cjs'), 'utf8');
  for (const name of ['narrowHelix', 'packsChips', 'helixSlope', 'emitOneCircle']) {
    assert.ok(html.indexOf('function ' + name + '(') >= 0, name);
    assert.equal(body(html, name), body(lib, name), name);
  }
});
test('a narrow hole never comes down faster than the feed', () => {
  const g = makeQuickCutGenerator(false);
  const p = { bitDiameter: 12.7, feedRate: 1000, plungeFeedRate: 4000, spindleRpm: 17500, spindleDelay: 0, depth: 3, depthOfCut: 1, origin: 'center', cutType: 'inner', diameter: 13.4, machineAccelMm: 700 };
  const out = g.generateCircleProgram(p);
  assert.deepEqual(out.match(/^G1 Z-[\d.]+ F\d+$/gm), ['G1 Z-1.000 F1000', 'G1 Z-2.000 F1000', 'G1 Z-3.000 F1000']);
  // Slower, it spirals: Z at the feed's 1000, not the 4000 asked.
  const slow = g.generateCircleProgram({ ...p, machineAccelMm: 5000 });
  helixZRate(slow).forEach(v => assert.ok(v <= 1000 + 15, 'Z rate ' + v));
});

test('a narrow Concentric copy of a compression bit\'s hole is warned about too', () => {
  const g = makeQuickCutGenerator(false);
  const p = { bitDiameter: 6.35, feedRate: 1500, plungeFeedRate: 400, spindleRpm: 18000, spindleDelay: 0, depth: 3, depthOfCut: 1, origin: 'center', cutType: 'inner', diameter: 20, bitCut: 'compression',
    concentric: { enabled: true, copies: 1, direction: 'inside', stepMode: 'distance', step: 6.3, spacing: 'offset', shiftX: 0, shiftY: 0, turn: 0 } };
  assert.doesNotMatch(g.generateCircleProgram({ ...p, concentric: null }), /WARNING: compression/);
  assert.match(g.generateCircleProgram(p), /^\(WARNING: compression bit in a narrow hole/m);
});

test('programs are printable ASCII: degree and times signs spelled out', () => {
  const pats = [null,
    { enabled: true, style: 'linear', xCount: 3, yCount: 2, xDist: 40, yDist: 30, angle: 36.123, rotateShapes: true },
    { enabled: true, style: 'circular', count: 6, radius: 50, startAngle: 15.5, totalAngle: 270, follow: true }];
  for (const imp of [false, true]) {
    const g = makeQuickCutGenerator(imp);
    const outs = [];
    for (const pattern of pats) {
      outs.push(g.generateRectangleProgram(baseParams({ startAngleDeg: 33.3, pattern })));
      outs.push(g.generateCircleProgram(circleBase({ pattern })));
      outs.push(g.generatePolygonProgram(polygonBase({ startAngleDeg: 123.456, pattern })));
      outs.push(g.generateKeyholeProgram(keyholeBase({ startAngleDeg: 271.25, pattern })));
      outs.push(g.generateDrillProgram(drillBase({ pattern })));
      outs.push(g.generateSlotProgram(slotBase({ angleDeg: 123.456, pattern })));
      outs.push(g.generateSlotProgram(slotBase({ slotType: 'arc', startAngleDeg: 12.5, sweepDeg: 222.25, pattern })));
    }
    for (const out of outs) for (const line of out.split('\n')) {
      assert.doesNotMatch(line, /[^\x20-\x7e]|[!?~]/, line);
      assert.ok(line.length <= 79, line);
    }
    const all = outs.join('\n');
    assert.match(all, /\(QuickCut: Rectangle x 6\)/);
    assert.match(all, /angle=36\.123 deg rotated/);
    assert.match(all, /Start Angle: 123\.456 deg/);
  }
});

test('config.html carries the same ASCII pass as lib/quickcut-gcode.cjs', () => {
  const fs = require('node:fs'), path = require('node:path');
  const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
  const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'quickcut-gcode.cjs'), 'utf8');
  const chunk = (src) => {
    const a = src.indexOf('var ASCII_SPELLED'), b = src.indexOf('function penLimited(');
    assert.ok(a > 0 && b > a);
    return src.slice(a, b).split('\n').map(l => l.trim()).join('\n');
  };
  assert.equal(chunk(html), chunk(lib));
  assert.match(lib, /api\[k\] = asciiOnly\(api\[k\]\)/);
  assert.match(html, /api\[k\] = asciiOnly\(api\[k\]\)/);
});

// Target Depth / Thickness: the first and last passes across hang over the
// stock by Overrun or (100 - Stepover)% of the bit, whichever is more, so
// no whole pass runs in the air beside the stock, and the stock is still
// surfaced edge to edge. Simulated on a grid.
test('planer: edge passes hang over the stock by max(Overrun, bit - stepover); none in the air; stock covered', () => {
  const segDist = (px, py, m) => {
    const dx = m.x1 - m.x0, dy = m.y1 - m.y0, L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((px - m.x0) * dx + (py - m.y0) * dy) / L2)) : 0;
    return Math.hypot(px - (m.x0 + t * dx), py - (m.y0 + t * dy));
  };
  let n = 0;
  for (const imperial of [false, true]) {
    const k = imperial ? 1 / 25.4 : 1, gen = makeQuickCutGenerator(imperial).generatePlanerProgram;
    for (const [pattern, extra] of [['zigzagY', {}], ['zigzagX', {}], ['zigzagY', { cutDirection: 'climb' }], ['spiral', {}], ['spiral', { spiralFrom: 'inside' }]])
    for (const bit of [3.175, 12.7, 25.4, 50.8]) for (const so of [10, 40, 75, 85, 100]) for (const ov of [0, 2, 30])
    for (const [W, H, origin] of [[100, 80, 'front-left'], [60, 45, 'center'], [41, 9, 'back-right'], [300, 200, 'front-left'], [5, 300, 'back-left']]) {
      const d = bit * k, r = d / 2, s = d * so / 100, over = ov * k, w = W * k, h = H * k;
      const g = gen(planerBase(Object.assign({ width: w, height: h, overrun: over, origin, pattern, bitDiameter: d, stepoverPct: so, depth: 1 * k, depthOfCut: 1 * k }, extra)));
      const cuts = planerCuts(g.split('(Pass Z')[1] ? g.split('(Pass Z').slice(0, 2).join('(Pass Z') : g);
      const x0 = /right/.test(origin) ? -w : origin === 'center' ? -w / 2 : 0, y0 = /back/.test(origin) ? -h : origin === 'center' ? -h / 2 : 0;
      const label = `${imperial ? 'in' : 'mm'} ${pattern} ${JSON.stringify(extra)} bit ${bit} so ${so} ov ${ov} ${W}x${H} ${origin}`;
      const tol = imperial ? 0.0003 : 0.005;
      // Covered: every grid point of the stock within the bit's radius of a cut.
      // A grid, and finely along the edges (where a nub would be).
      const pts = [];
      for (let i = 0; i <= 20; i++) for (let j = 0; j <= 20; j++) pts.push([x0 + w * i / 20, y0 + h * j / 20]);
      for (let i = 0; i <= 400; i++) {
        pts.push([x0 + w * i / 400, y0], [x0 + w * i / 400, y0 + h], [x0, y0 + h * i / 400], [x0 + w, y0 + h * i / 400]);
      }
      for (const [px, py] of pts) assert.ok(cuts.some(m => segDist(px, py, m) <= r + tol), `${label}: (${px}, ${py}) not surfaced`);
      const narrow = (pattern === 'zigzagX' ? h : pattern === 'zigzagY' ? w : Math.min(w, h)) + 2 * (Math.max(over, d - s, pattern === 'spiral' ? r * (1 - Math.SQRT1_2) : 0, imperial ? 0.002 : 0.05) - r) <= 0;
      if (narrow) {
        assert.match(g, /^\(One pass down the middle: the stock is narrower than the bit\)$/m, label);
        // One straight pass per depth: no lap goes round, nothing runs back.
        assert.ok(cuts.every(m => Math.abs(m.x0 - m.x1) < 1e-9 || Math.abs(m.y0 - m.y1) < 1e-9), label);
        assert.equal(cuts.filter(m => Math.hypot(m.x1 - m.x0, m.y1 - m.y0) > Math.max(w, h) / 2).length, 1, label);
        n++;
        continue;
      }
      const hang = Math.max(over, d - s, pattern === 'spiral' ? r * (1 - Math.SQRT1_2) : 0, imperial ? 0.002 : 0.05);
      // In the air (the bit never touches the stock): only short moves, a
      // stepover or a turn, unless Overrun asks to reach farther than the bit.
      if (hang < d - tol) {
        for (const m of cuts) {
          const cx = Math.max(x0, Math.min(x0 + w, (m.x0 + m.x1) / 2)), cy = Math.max(y0, Math.min(y0 + h, (m.y0 + m.y1) / 2));
          const near = Math.min(...[0, 0.25, 0.5, 0.75, 1].map(t => {
            const px = m.x0 + t * (m.x1 - m.x0), py = m.y0 + t * (m.y1 - m.y0);
            return Math.hypot(px - Math.max(x0, Math.min(x0 + w, px)), py - Math.max(y0, Math.min(y0 + h, py)));
          }), Math.hypot(cx - (m.x0 + m.x1) / 2, cy - (m.y0 + m.y1) / 2));
          // (A spiral from inside leaves along its first side to clear of the stock.)
          const leadOut = extra.spiralFrom === 'inside' && Math.abs(m.y0 - m.y1) < 1e-9 && Math.abs(m.x1 - (x0 - over - r)) <= tol;
          if (near > r + tol && !leadOut) assert.ok(Math.hypot(m.x1 - m.x0, m.y1 - m.y0) <= 2 * s + tol, `${label}: a ${Math.hypot(m.x1 - m.x0, m.y1 - m.y0)} long cut in the air`);
        }
      }
      // The outermost passes across hang over by exactly that (when the stock is wider than the bit).
      if (pattern !== 'spiral') {
        const crossW = pattern === 'zigzagX' ? h : w, lo = pattern === 'zigzagX' ? y0 : x0;
        if (crossW + 2 * (hang - r) > 0) {
          const pos = cuts.filter(m => pattern === 'zigzagX' ? Math.abs(m.y0 - m.y1) < 1e-9 : Math.abs(m.x0 - m.x1) < 1e-9).map(m => pattern === 'zigzagX' ? m.y0 : m.x0);
          // (Y words of the zigzag keep 3 decimals in inches too.)
          const pt = imperial ? 0.0006 : tol;
          assert.ok(Math.abs(Math.min(...pos) - (lo - (hang - r))) <= pt, `${label}: first pass at ${Math.min(...pos)}`);
          assert.ok(Math.abs(Math.max(...pos) - (lo + crossW + (hang - r))) <= pt, `${label}: last pass at ${Math.max(...pos)}`);
        }
      }
      n++;
    }
  }
  assert.ok(n > 1000);
});

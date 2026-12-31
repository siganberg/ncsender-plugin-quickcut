/**
 * QuickCut G-code generators.
 *
 * MUST STAY IN SYNC WITH the inline generators inside config.html.
 * ncSenderPro V2's plugin server hands config.html to the dialog
 * verbatim and won't inject external JS, so the browser-side copies
 * live inline there — this file is the Node-loadable twin used by
 * tests/quickcut-gcode.test.cjs. Every fix to a generator must be
 * applied to BOTH files.
 *
 * Arc lines emit endpoints AND I/J offsets at toFixed(5) -- and so do the
 * G0/G1 moves that place the tool at an arc's start -- so start-vs-
 * end radius stays within grblHAL's default arc tolerance ($12 ≈
 * 0.002 mm / 0.00008 in). Anything lower can flip a corner arc into
 * error:33 "Motion command target is invalid" — same class of bug we
 * hit on ToolBench Boring.
 */
function makeQuickCutGenerator(isImperial) {
  var safeHopDelta = isImperial ? (5 * 0.0393701) : 5;
  // X/Y decimals for G0/G1 moves. An arc starting where a move left the tool
  // needs its start within grblHAL's arc tolerance (~0.002 mm). 3 decimals is
  // 0.0005 mm in metric but 0.0127 mm in inches (error:33), so inches get 5,
  // like the arc words themselves.
  var xyDp = isImperial ? 5 : 3;
  // A drag knife, pen or laser: straight down at each start, in place of
  // every ramp and helix (set by programHeader from straightEntry).
  var straightIn = false;

  // params.machineTopZMm: the highest machine Z the firmware allows (mm),
  // under 0 when grblHAL's hard limits keep the homing pull-off ($27) off
  // the top: G53 Z0 there is a soft-limit alarm. Safe Z moves stop at it,
  // rounded down, never up into it, in inches.
  function machineTopZ(params) {
    var t = params && params.machineTopZMm;
    return typeof t === 'number' && isFinite(t) && t < 0 ? t : null;
  }
  function g53ZLine(zMm, params) {
    var k = isImperial ? 0.0393701 : 1;
    var top = machineTopZ(params);
    var z = (zMm * k).toFixed(3);
    if (top !== null && +z > top * k) z = (Math.floor(top * k * 1000 + 1e-9) / 1000).toFixed(3);
    return 'G53 G0 Z' + z;
  }
  function coreSafeZLine(safeZHeightMm, params) {
    if (typeof safeZHeightMm !== 'number' || !isFinite(safeZHeightMm)) return null;
    return g53ZLine(safeZHeightMm, params);
  }
  // No Safe Z: machine Z0, or the top of Z travel when that's lower.
  function topZLine(params, note) {
    return machineTopZ(params) === null ? 'G53 G0 Z0' + (note ? ' ; ' + note + ' machine Z0' : '')
      : g53ZLine(0, params) + (note ? ' ; ' + note + ' the top of Z travel' : '');
  }

  // ncSender 2.0.228 and Pro 2.0.326 run $SAFEZ: up to the Safe Z setting
  // when the line runs, in the program's units, with no G20/G21 left behind.
  // params.safeZCommand says this ncSender has it; older ones get the move.
  function safeZRetract(params, note) {
    return params && params.safeZCommand ? '$SAFEZ' + (note ? ' ; ' + note : '') : null;
  }

  // Where the shape's local (0, 0) sits relative to workpiece origin.
  // `origin` names WHICH POINT of the shape's bounding box lands on
  // workpiece (0, 0). Returned offset is added to a shape-local coord
  // to produce the workpiece coord.
  function originOffset(origin, width, height) {
    // See config.html for the naming convention (back = +Y, front = -Y).
    switch (origin) {
      case 'center':        return { x:  0,         y:  0          };
      case 'back-left':     return { x:  width / 2, y: -height / 2 };
      case 'back-center':   return { x:  0,         y: -height / 2 };
      case 'back-right':    return { x: -width / 2, y: -height / 2 };
      case 'left-center':   return { x:  width / 2, y:  0          };
      case 'right-center':  return { x: -width / 2, y:  0          };
      case 'front-left':    return { x:  width / 2, y:  height / 2 };
      case 'front-center':  return { x:  0,         y:  height / 2 };
      case 'front-right':   return { x: -width / 2, y:  height / 2 };
      default:              return { x:  0,         y:  0          };
    }
  }

  // A G-code comment ends at the first ')', and comments can't nest:
  // "(Origin (start side): left)" left ": left)" as G-code and the
  // controller rejected it (error:1), stopping the job on line 5.
  function comment(text) {
    return '(' + String(text).replace(/\(/g, '[').replace(/\)/g, ']') + ')';
  }

  // M6 with the picked tool's name after it, as printable ASCII without the
  // realtime characters ! ? ~, in 79 characters like every QuickCut line.
  function toolChangeLine(params) {
    var line = 'M6 T' + params.toolNumber + ' ; Tool change';
    var name = String(params.toolName || '').replace(/[^\x20-\x7e]|[!?~]/g, '').replace(/\s+/g, ' ').trim();
    return name ? (line + ': ' + name).slice(0, 79).trim() : line;
  }

  // A pen or a drag knife (ncSender's tool types) doesn't spin: ncSender
  // refuses M3/M4 while one is loaded and stops the job, so its program
  // has no spindle start, wait or stop. Older ncSender ignores the type.
  function toolSpins(params) {
    return !/^(pen|drag[-_ ]?knife)$/i.test(String((params && params.toolType) || '').trim());
  }
  // A tool that doesn't spin goes straight down at each start: what it
  // is ('pen', 'drag knife', or params.straightIn, e.g. 'laser'), or ''
  // for a bit that ramps in.
  function straightEntry(params) {
    if (params.straightIn) return String(params.straightIn);
    if (toolSpins(params)) return '';
    return /^pen$/i.test(String(params.toolType).trim()) ? 'pen' : 'drag knife';
  }

  function programHeader(params, opts) {
    var unitsCode = isImperial ? 'G20' : 'G21';
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var lines = [];
    var entry = straightEntry(params);
    straightIn = !!entry;
    lines.push(comment('QuickCut: ' + opts.shapeLabel));
    if (opts.extraComments) {
      for (var i = 0; i < opts.extraComments.length; i++) lines.push(comment(opts.extraComments[i]));
    }
    if (params.cutType) lines.push(comment('Cut Type: ' + params.cutType));
    if (/^(inner|outer|clearing)$/.test(params.cutType) && /^(climb|conventional)$/.test(params.cutDirection)) lines.push(comment('Cut Direction: ' + params.cutDirection));
    if (straightIn) lines.push(comment('Entry: straight down, no ramps, for a ' + entry));
    lines.push(comment('Z0: ' + (opts.z0 || 'the top of the stock')));
    lines.push('(Bit Diameter: ' + params.bitDiameter + unitsLabel + (params.toolNumber > 0 ? ', T' + params.toolNumber : '') + ')');
    lines.push('(Feed Rate: ' + params.feedRate + unitsLabel + '/min, Spindle: ' + (toolSpins(params) ? params.spindleRpm + 'RPM' : 'off, the tool does not spin') + ')');
    lines.push('');
    lines.push(unitsCode + ' ; ' + (isImperial ? 'Imperial' : 'Metric') + ' units');
    lines.push('G17 ; XY plane selection');
    lines.push('G90 ; Absolute positioning');
    lines.push('G94 ; Feed rate per minute');
    lines.push('');
    var csz = coreSafeZLine(params.safeZHeightMm, params);
    var sz = safeZRetract(params, 'Move to safe Z');
    if (sz) lines.push(sz);
    else if (csz) lines.push(csz + ' ; Move to safe Z');
    else lines.push(topZLine(params, 'Move to'));
    // A tool changer's machine: change to the bit's tool first, then back
    // up to safe Z, as the tool change may leave it lower.
    if (params.toolNumber > 0) {
      lines.push(toolChangeLine(params));
      lines.push(unitsCode + ' G90 ; Units and absolute again after it');
      lines.push(sz || ((csz || topZLine(params)) + ' ; Move to safe Z'));
    }
    lines.push('');
    return lines;
  }

  function machineSafeZLine(params) {
    return safeZRetract(params) || coreSafeZLine(params.safeZHeightMm, params) || topZLine(params);
  }

  function programFooter(params) {
    var lines = [];
    var csz = coreSafeZLine(params.safeZHeightMm, params);
    var sz = safeZRetract(params, 'Return to safe Z');
    if (sz) lines.push(sz);
    else if (csz) lines.push(csz + ' ; Return to safe Z');
    else lines.push(topZLine(params, 'Return to'));
    if (params.mistM7 || params.floodM8) lines.push('M9 ; Coolant off');
    if (params.spindleRpm > 0 && toolSpins(params)) lines.push('M5 ; Stop spindle');
    lines.push('M30 ; Program end');
    return lines;
  }

  function startupBlock(params) {
    var lines = [];
    if (params.mistM7) lines.push('M7 ; Mist coolant on');
    if (params.floodM8) lines.push('M8 ; Flood coolant on');
    if (params.spindleRpm > 0 && toolSpins(params)) {
      lines.push('M3 S' + params.spindleRpm + ' ; Start spindle');
      if (params.spindleDelay > 0) {
        lines.push('G4 P' + params.spindleDelay + ' ; Wait ' + params.spindleDelay + ' seconds');
      }
    }
    return lines;
  }

  // Rotate a point (x, y) around a pivot (px, py) by `deg`. Used to
  // implement circular-pattern "Rotate Object" — each instance's shape
  // is emitted rotated so its local +X points outward from the pattern
  // center. deg=0 returns the point unchanged.
  function rotatePoint(px, py, x, y, deg) {
    if (!deg) return { x: x, y: y };
    var rad = deg * Math.PI / 180;
    var cos = Math.cos(rad), sin = Math.sin(rad);
    var dx = x - px, dy = y - py;
    return { x: px + dx * cos - dy * sin, y: py + dx * sin + dy * cos };
  }

  // Emit one CCW rectangle lap at constant Z. Path starts at mid-bottom
  // of the given (cx, cy, halfW, halfH, cornerR) geometry. First G1 tag
  // gets the feed rate; subsequent segments inherit it.
  //
  // If geom.rotationDeg is set, every output coord is rotated around
  // (cx, cy). Rotation preserves distances and CCW-ness, so G3 stays G3
  // and I/J are recomputed as (rotated-center − rotated-start).
  //
  // Shared between the perimeter cutter and the clearing cutter — the
  // clearing pass calls this once per concentric offset level per depth.
  function emitRectanglePath(lines, geom, feedRate) {
    var cx = geom.cx, cy = geom.cy;
    var halfW = geom.halfW, halfH = geom.halfH;
    var cornerR = geom.cornerR;
    var rot = geom.rotationDeg || 0;
    var xR = cx + halfW, xL = cx - halfW;
    var yT = cy + halfH, yB = cy - halfH;
    var startX = cx, startY = yB;
    var feedSuffix = ' F' + feedRate;

    function g1(x, y, withFeed) {
      var p = rotatePoint(cx, cy, x, y, rot);
      lines.push('G1 X' + p.x.toFixed(xyDp) + ' Y' + p.y.toFixed(xyDp) + (withFeed ? feedSuffix : ''));
    }
    function g3(endX, endY, ctrX, ctrY, prevX, prevY) {
      var e = rotatePoint(cx, cy, endX, endY, rot);
      var c = rotatePoint(cx, cy, ctrX, ctrY, rot);
      var s = rotatePoint(cx, cy, prevX, prevY, rot);
      lines.push('G3 X' + e.x.toFixed(5) + ' Y' + e.y.toFixed(5) +
                 ' I' + (c.x - s.x).toFixed(5) + ' J' + (c.y - s.y).toFixed(5));
    }

    if (cornerR <= 0) {
      g1(xR, yB, true);
      g1(xR, yT, false);
      g1(xL, yT, false);
      g1(xL, yB, false);
      g1(startX, startY, false);
      return;
    }

    var xRt = xR - cornerR, xLt = xL + cornerR;
    var yTt = yT - cornerR, yBt = yB + cornerR;

    // Original arc centres (unrotated). Each corner arc's center sits
    // at the corner's tangent-crossing point, cornerR from both edges.
    // Bottom-right: center (xRt, yBt) — start (xRt, yB), end (xR, yBt)
    // Top-right:    center (xRt, yTt) — start (xR, yTt), end (xRt, yT)
    // Top-left:     center (xLt, yTt) — start (xLt, yT), end (xL, yTt)
    // Bottom-left:  center (xLt, yBt) — start (xL, yBt), end (xLt, yB)
    g1(xRt, yB, true);
    g3(xR, yBt, xRt, yBt, xRt, yB);
    g1(xR, yTt, false);
    g3(xRt, yT, xRt, yTt, xR, yTt);
    g1(xLt, yT, false);
    g3(xL, yTt, xLt, yTt, xLt, yT);
    g1(xL, yBt, false);
    g3(xLt, yB, xLt, yBt, xL, yBt);
    g1(startX, startY, false);
  }

  // Build the base tool-path geometry for a rectangle. Returns the
  // outermost path (perimeter cut) — clearing walks inward from here.
  // Optional (offsetX, offsetY) shifts the whole geometry — used to
  // place shape instances at pattern positions without touching the
  // origin selector.
  function computeRectangleGeom(params, offsetX, offsetY, rotationDeg) {
    var width = params.width, height = params.height;
    var cornerRadius = Math.max(0, params.cornerRadius || 0);
    var cutType = params.cutType || 'inner';
    var toolRadius = params.bitDiameter / 2;

    var pathHalfW, pathHalfH, cornerR;
    if (cutType === 'inner' || cutType === 'clearing') {
      pathHalfW = width / 2 - toolRadius;
      pathHalfH = height / 2 - toolRadius;
    } else {
      pathHalfW = width / 2 + toolRadius;
      pathHalfH = height / 2 + toolRadius;
    }
    if (cornerRadius <= 0) {
      cornerR = 0;
    } else if (cutType === 'inner' || cutType === 'clearing') {
      cornerR = Math.max(0, cornerRadius - toolRadius);
    } else {
      cornerR = cornerRadius + toolRadius;
    }
    cornerR = Math.min(cornerR, Math.min(pathHalfW, pathHalfH));

    // Origin is handled by the pattern loop via computePatternAnchorShift;
    // this fn just centers the shape at the passed offset.
    return {
      cx: (offsetX || 0), cy: (offsetY || 0),
      halfW: pathHalfW, halfH: pathHalfH,
      cornerR: cornerR,
      toolRadius: toolRadius,
      rotationDeg: rotationDeg || 0
    };
  }

  // Linear/Honeycomb grids are laid out along local axes (xDist = step
  // along the row, yDist = step between rows), then the whole grid is
  // rotated by pattern.angle (degrees, CCW from +X) about the first
  // instance. So at 36° xDist is the center-to-center distance along the
  // 36° line, not an X distance. rotateShapes also turns each instance
  // by the same angle so it sits square to the row.
  function applyGridAngle(positions, pattern) {
    var angle = Number(pattern.angle) || 0;
    if (!angle) return positions;
    var rotDeg = pattern.rotateShapes ? angle : 0;
    return positions.map(function(p) {
      var r = rotatePoint(0, 0, p.x, p.y, angle);
      return Object.assign({}, p, { x: r.x, y: r.y, rotDeg: (p.rotDeg || 0) + rotDeg });
    });
  }

  // Extent on an axis: xDist / yDist are first-to-last center, and the
  // copies spread evenly over it. Per axis (xExtent / yExtent), or both
  // axes with spacing: 'extent'.
  function patternAxisExtent(pattern, axis) {
    return pattern.spacing === 'extent' || !!pattern[axis + 'Extent'];
  }

  // Expand a pattern definition into a list of {x, y} instance offsets.
  // Origin (0, 0) is always the base position. Pattern disabled or
  // missing → one instance at origin.
  function computePatternPositions(pattern) {
    if (!pattern || !pattern.enabled) return [{ x: 0, y: 0, rotDeg: 0 }];
    var positions = [];
    if (pattern.style === 'linear' || pattern.style === 'honeycomb') {
      var xCount = Math.max(1, Math.floor(pattern.xCount || 1));
      var yCount = Math.max(1, Math.floor(pattern.yCount || 1));
      var xDist = pattern.xDist || 0;
      var yDist = pattern.yDist || 0;
      // Extent mode (CAD's "Extent" linear pattern): the distances are
      // first-to-last center, and the copies are spread evenly over it.
      if (patternAxisExtent(pattern, 'x')) xDist = patternStep(xDist, xCount);
      if (patternAxisExtent(pattern, 'y')) yDist = patternStep(yDist, yCount);
      // Rows outer, columns inner — cutting order is left-to-right,
      // then next row. Signed distances → negative dX/dY reverses
      // direction; the first instance is always at (0, 0).
      // Honeycomb: yCount is every row, the shifted ones included: rows
      // alternate primary and shifted (X moved by xDist/2), starting
      // with a primary row, so an even count ends on a shifted row.
      // yDist is row to row (with Extent, first row to last).
      // hexTrim (Symmetric Ends): shifted rows get one fewer item so
      // the pattern's left/right ends align on the primary rows.
      var isHoney = pattern.style === 'honeycomb';
      if (isHoney) {
        var hexTrim = !!pattern.hexTrim;
        for (var j = 0; j < yCount; j++) {
          var shifted = j % 2 === 1;
          var rowCount = shifted && hexTrim ? Math.max(0, xCount - 1) : xCount;
          for (var i = 0; i < rowCount; i++) {
            positions.push({ x: i * xDist + (shifted ? xDist / 2 : 0), y: j * yDist, rotDeg: 0 });
          }
        }
        return applyGridAngle(positions, pattern);
      }
      for (var jj = 0; jj < yCount; jj++) {
        for (var ii = 0; ii < xCount; ii++) {
          positions.push({ x: ii * xDist, y: jj * yDist, rotDeg: 0 });
        }
      }
      return applyGridAngle(positions, pattern);
    }
    // Grid (straight Slot): one copy per line, each carrying the length it
    // spans, so the lines run from the first to the last line across them.
    // Rows (along X) first, then columns turned 90°. With one row or
    // column there's nothing for the other direction to span.
    if (pattern.style === 'grid') {
      var gxCount = Math.max(1, Math.floor(pattern.xCount || 1));
      var gyCount = Math.max(1, Math.floor(pattern.yCount || 1));
      var gxDist = pattern.xDist || 0;
      var gyDist = pattern.yDist || 0;
      if (patternAxisExtent(pattern, 'x')) gxDist = patternStep(gxDist, gxCount);
      if (patternAxisExtent(pattern, 'y')) gyDist = patternStep(gyDist, gyCount);
      var spanX = (gxCount - 1) * gxDist, spanY = (gyCount - 1) * gyDist;
      if (gxCount > 1) {
        for (var gr = 0; gr < gyCount; gr++) positions.push({ x: spanX / 2, y: gr * gyDist, rotDeg: 0, span: Math.abs(spanX) });
      }
      if (gyCount > 1) {
        for (var gc = 0; gc < gxCount; gc++) positions.push({ x: gc * gxDist, y: spanY / 2, rotDeg: 90, span: Math.abs(spanY) });
      }
      if (!positions.length) positions.push({ x: 0, y: 0, rotDeg: 0, span: 0 });
      // The lines always run along the turned grid.
      return applyGridAngle(positions, Object.assign({}, pattern, { rotateShapes: true }));
    }
    if (pattern.style === 'circular' || pattern.style === 'circular-follow') {
      var count = Math.max(1, Math.floor(pattern.count || 1));
      var radius = pattern.radius || 0;
      var startAngle = pattern.startAngle || 0;
      // Total Angle (default 360): a full circle spaces the copies evenly
      // all the way round; a smaller arc puts the first and last copy at
      // its two ends. Negative runs clockwise.
      var step = circularStep(pattern.totalAngle, count);
      // 'circular-follow' rotates each instance to keep the same facing
      // relative to the pattern center as the first copy has (CAM's classic
      // "orient along path" flag).
      // Legacy support: { style: 'circular', rotate: true } also enables it.
      var doRotate = pattern.style === 'circular-follow' || !!pattern.rotate;
      for (var k = 0; k < count; k++) {
        var deg = startAngle + step * k;
        var rad = deg * Math.PI / 180;
        positions.push({
          x: radius * Math.cos(rad),
          y: radius * Math.sin(rad),
          // Turned by how far round the circle the copy is from the
          // first one, so the first copy matches the shape preview.
          rotDeg: doRotate ? deg - startAngle : 0
        });
      }
      return positions;
    }
    return [{ x: 0, y: 0, rotDeg: 0 }];
  }

  // A stable name for each pattern position, in the same order as
  // computePatternPositions: "column,row" (1-based) for Linear and
  // Honeycomb, where Honeycomb's shifted rows are the even rows, and
  // the copy number for Circular. Unlike a plain index, a column/row
  // name keeps naming the same hole when a count changes.
  function patternPositionKeys(pattern) {
    if (!pattern || !pattern.enabled) return ['1,1'];
    var keys = [];
    if (pattern.style === 'linear' || pattern.style === 'honeycomb') {
      var xCount = Math.max(1, Math.floor(pattern.xCount || 1));
      var yCount = Math.max(1, Math.floor(pattern.yCount || 1));
      var isHoney = pattern.style === 'honeycomb';
      var shiftedCount = isHoney && pattern.hexTrim ? Math.max(0, xCount - 1) : xCount;
      for (var j = 0; j < yCount; j++) {
        var rowCount = isHoney && j % 2 === 1 ? shiftedCount : xCount;
        for (var i = 0; i < rowCount; i++) keys.push((i + 1) + ',' + (j + 1));
      }
      return keys;
    }
    if (pattern.style === 'circular' || pattern.style === 'circular-follow') {
      var count = Math.max(1, Math.floor(pattern.count || 1));
      for (var c = 0; c < count; c++) keys.push(String(c + 1));
      return keys;
    }
    return ['1,1'];
  }

  // Drill origin: one of the nine bbox points, or "hole:<key>" to put
  // X0 Y0 on that hole's center (picked by clicking the preview). A
  // hole the pattern no longer has falls back to center.
  function resolveDrillOrigin(origin, pattern, positions, bitDiameter, inset) {
    origin = origin || 'center';
    var note = '';
    var m = /^hole:(.+)$/.exec(origin);
    if (m) {
      var idx = patternPositionKeys(pattern).indexOf(m[1]);
      if (idx >= 0 && idx < positions.length) {
        var parts = m[1].split(',');
        return {
          shift: { x: -positions[idx].x, y: -positions[idx].y },
          index: idx,
          label: parts.length === 2
            ? 'hole at column ' + parts[0] + ', row ' + parts[1]
            : 'hole ' + parts[0]
        };
      }
      origin = 'center';
      note = ' (picked hole not in pattern)';
    }
    return {
      shift: computePatternAnchorShift(origin, positions, circleShapeBbox({ diameter: bitDiameter || 0 }), inset),
      index: -1,
      // Drill places its holes without Shift: no "shifted" note for one it doesn't apply.
      label: origin + note + insetNote(origin, insetShift(inset) ? null : inset)
    };
  }

  // Axis-aligned extents of a shape bbox after rotating it by `deg`
  // about the instance center. deg=0 returns the bbox unchanged.
  function rotatedBbox(bbox, deg) {
    if (!deg) return bbox;
    var corners = [[bbox.minX, bbox.minY], [bbox.maxX, bbox.minY],
                   [bbox.maxX, bbox.maxY], [bbox.minX, bbox.maxY]];
    var out = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    for (var i = 0; i < corners.length; i++) {
      var r = rotatePoint(0, 0, corners[i][0], corners[i][1], deg);
      if (r.x < out.minX) out.minX = r.x;
      if (r.x > out.maxX) out.maxX = r.x;
      if (r.y < out.minY) out.minY = r.y;
      if (r.y > out.maxY) out.maxY = r.y;
    }
    return out;
  }

  // Given the raw pattern positions and a shape's local bbox (in
  // shape-centered coords, i.e. relative to each instance's own
  // center), return the (dx, dy) shift to apply to every pattern
  // position so the requested `origin` point of the WHOLE PATTERN's
  // aggregate bounding box lands at machine (0, 0).
  //
  // With a single-instance pattern this collapses to the classic
  // "origin relative to one shape" behavior — for a 1-element list,
  // aggregate bbox == shape bbox — so the same helper works both
  // with and without a Pattern enabled.
  //
  // `inset` (optional) keeps that box clear of the origin point: the
  // anchor moves outward by it on each side the origin is on, so the cut
  // moves inward (front-left: +X and +Y; back-center: -Y only; center:
  // nothing). E.g. a juice groove 10 mm in from a board's corner. A
  // negative inset moves the cut outward past the origin instead, e.g. a
  // Slot centre line rounding a stock corner (inset = -bit diameter).
  // An inset { x, y, to: 'center' } is to the copies' centers instead: the
  // box is round the centers, e.g. the first of a row of holes 10 mm in
  // from a corner whatever the bit.
  function computePatternAnchorShift(origin, positions, shapeBbox, inset) {
    var minX = Infinity, maxX = -Infinity;
    var minY = Infinity, maxY = -Infinity;
    // To the centers only on the axis the inset is on (left / right: X;
    // front / back: Y); the other axis, and a center origin, keep the box
    // round the cut, so a shape that isn't symmetric about its center
    // doesn't move there.
    var toCenter = !!(inset && inset.to === 'center');
    var centerX = toCenter && /left|right/.test(origin || ''), centerY = toCenter && /^(front|back)/.test(origin || '');
    for (var i = 0; i < positions.length; i++) {
      var p = positions[i];
      // shapeBbox can be a function of the position, for a shape whose
      // footprint isn't symmetric about its own origin (Keyhole).
      var b = typeof shapeBbox === 'function' ? shapeBbox(p) : rotatedBbox(shapeBbox, p.rotDeg);
      if (centerX || centerY) b = { minX: centerX ? 0 : b.minX, maxX: centerX ? 0 : b.maxX, minY: centerY ? 0 : b.minY, maxY: centerY ? 0 : b.maxY };
      if (p.x + b.minX < minX) minX = p.x + b.minX;
      if (p.x + b.maxX > maxX) maxX = p.x + b.maxX;
      if (p.y + b.minY < minY) minY = p.y + b.minY;
      if (p.y + b.maxY > maxY) maxY = p.y + b.maxY;
    }
    var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    var anchorX, anchorY;
    // Machine convention: back = +Y (maxY), front = -Y (minY).
    switch (origin) {
      case 'back-left':    anchorX = minX; anchorY = maxY; break;
      case 'back-center':  anchorX = cx;   anchorY = maxY; break;
      case 'back-right':   anchorX = maxX; anchorY = maxY; break;
      case 'left-center':  anchorX = minX; anchorY = cy;   break;
      case 'right-center': anchorX = maxX; anchorY = cy;   break;
      case 'front-left':   anchorX = minX; anchorY = minY; break;
      case 'front-center': anchorX = cx;   anchorY = minY; break;
      case 'front-right':  anchorX = maxX; anchorY = minY; break;
      default:             anchorX = cx;   anchorY = cy;   break;
    }
    var ins = insetApplies(origin, inset) ? insetXY(inset) : { x: 0, y: 0 };
    if (/left/.test(origin)) anchorX -= ins.x;
    if (/right/.test(origin)) anchorX += ins.x;
    if (/^front/.test(origin)) anchorY -= ins.y;
    if (/^back/.test(origin)) anchorY += ins.y;
    return { x: -anchorX, y: -anchorY };
  }

  // Inset only means something for a corner or edge of the origin box, on
  // the axis that edge is on. It's one number for both axes, or { x, y }
  // apart: X for a left / right origin, Y for front / back.
  function insetXY(inset) {
    return inset && typeof inset === 'object' ? { x: +inset.x || 0, y: +inset.y || 0 } : { x: inset || 0, y: inset || 0 };
  }
  function insetApplies(origin, inset) {
    if (insetShift(inset) || !/^(front|back|left|right)-/.test(origin || '')) return false;
    var i = insetXY(inset);
    return !!((/left|right/.test(origin) && i.x) || (/^(front|back)/.test(origin) && i.y));
  }

  // ", inset 10mm" (or ", inset X 10mm, Y 5mm") for the header's Origin
  // line, when it applies.
  // Shift (to: 'shift'): the origin point lands at X, Y from X0 Y0 (+X right,
  // +Y back), from any origin point; null when it isn't one, or is 0, 0.
  function insetShift(inset) {
    if (!inset || typeof inset !== 'object' || inset.to !== 'shift') return null;
    var x = +inset.x || 0, y = +inset.y || 0;
    return x || y ? { x: x, y: y } : null;
  }
  function insetNote(origin, inset) {
    var sh = insetShift(inset);
    if (sh) { var su = isImperial ? 'inch' : 'mm'; return ', shifted X ' + sh.x + su + ' Y ' + sh.y + su; }
    var toCenter = !!(inset && inset.to === 'center') && /^(front|back|left|right)-/.test(origin || '');
    if (!insetApplies(origin, inset)) return toCenter ? ', to the copies\' centers' : '';
    var u = isImperial ? 'inch' : 'mm', end = toCenter ? ' to centers' : '';
    if (!inset || typeof inset !== 'object' || inset.both) return ', inset ' + insetXY(inset).x + u + end;
    var i = insetXY(inset), parts = [];
    if (/left|right/.test(origin)) parts.push('X ' + i.x + u);
    if (/^(front|back)/.test(origin)) parts.push('Y ' + i.y + u);
    return ', inset ' + parts.join(', ') + end;
  }

  function rectangleShapeBbox(params) {
    if (isConvexShape(params)) return trapezoidShapeBbox(params);
    var W = params.width, H = params.height;
    return { minX: -W / 2, maxX: W / 2, minY: -H / 2, maxY: H / 2 };
  }

  function circleShapeBbox(params) {
    var R = params.diameter / 2;
    return { minX: -R, maxX: R, minY: -R, maxY: R };
  }

  function polygonShapeBbox(params) {
    if (params.kind === 'star') return segmentsBbox(starVertices(params).map(function(p, i, v) {
      var q = v[(i + 1) % v.length];
      return { type: 'line', x0: p.x, y0: p.y, x1: q.x, y1: q.y, len: 1 };
    }));
    var radius = params.radius != null ? params.radius : (params.diameter || 0) / 2;
    var sides = Math.max(3, Math.min(12, Math.floor(params.sides || 6)));
    // Rounded corners: the box of the core polygon (see
    // computePolygonGeom) grown by the corner radius.
    var apothem = radius * Math.cos(Math.PI / sides);
    var cornerR = Math.max(0, Math.min(params.cornerRadius || 0, apothem));
    if (cornerR > 0) {
      var core = polygonShapeBbox(Object.assign({}, params, { radius: (apothem - cornerR) / Math.cos(Math.PI / sides), cornerRadius: 0 }));
      return { minX: core.minX - cornerR, maxX: core.maxX + cornerR, minY: core.minY - cornerR, maxY: core.maxY + cornerR };
    }
    var startAngle = Math.PI / sides - Math.PI / 2 + (params.startAngleDeg || 0) * Math.PI / 180;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = 0; i < sides; i++) {
      var theta = startAngle + i * 2 * Math.PI / sides;
      var vx = radius * Math.cos(theta);
      var vy = radius * Math.sin(theta);
      if (vx < minX) minX = vx;
      if (vx > maxX) maxX = vx;
      if (vy < minY) minY = vy;
      if (vy > maxY) maxY = vy;
    }
    return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
  }

  // Spacing between copies when `extent` covers first to last center.
  function patternStep(extent, count) {
    return count > 1 ? extent / (count - 1) : 0;
  }

  // Degrees between circular copies for a Total Angle (see above).
  function circularStep(totalAngle, count) {
    var total = totalAngle == null || totalAngle === '' ? 360 : Number(totalAngle);
    if (Math.abs(total) >= 360) return (total < 0 ? -360 : 360) / count;
    return count > 1 ? total / (count - 1) : 0;
  }

  function patternDescription(p) {
    if (!p || !p.enabled) return '';
    if (p.style === 'linear' || p.style === 'honeycomb') {
      var label = p.style === 'honeycomb' ? 'Honeycomb' : 'Linear';
      var angle = Number(p.angle) || 0;
      var xc = Math.max(1, Math.floor(p.xCount || 1)), yc = Math.max(1, Math.floor(p.yCount || 1));
      var xe = patternAxisExtent(p, 'x'), ye = patternAxisExtent(p, 'y');
      var dims = xe || ye
        ? 'extent ' + (xe ? 'X=' + (p.xDist || 0) : '') + (xe && ye ? ', ' : '') + (ye ? 'Y=' + (p.yDist || 0) : '') +
          '; dX=' + (xe ? parseFloat(patternStep(p.xDist || 0, xc).toFixed(4)) : (p.xDist || 0)) +
          ', dY=' + (ye ? parseFloat(patternStep(p.yDist || 0, yc).toFixed(4)) : (p.yDist || 0))
        : 'dX=' + (p.xDist || 0) + ', dY=' + (p.yDist || 0);
      // Gap mode: the stock asked for between copies, which the spacings give.
      var gaps = [p.xGap != null ? 'X=' + p.xGap : '', p.yGap != null ? 'Y=' + p.yGap : ''].filter(Boolean).join(', ');
      // Overall mode: the edge-to-edge size asked for, which the spacings give.
      var overall = [p.xOverall != null ? 'X=' + p.xOverall : '', p.yOverall != null ? 'Y=' + p.yOverall : ''].filter(Boolean).join(', ');
      // A honeycomb counts its columns, the shifted ones too, as the dialog's
      // X Count does (xCount is the copies on a full row).
      var shownX = p.style === 'honeycomb' && yc > 1 ? 2 * xc - (p.hexTrim ? 1 : 0) : (p.xCount || 1);
      return label + ' ' + shownX + 'x' + (p.yCount || 1) +
             ' (' + dims + (overall ? '; overall ' + overall : '') + (gaps ? '; gap ' + gaps : '') + ')' +
             (angle ? ' angle=' + angle + '°' + (p.rotateShapes ? ' rotated' : '') : '');
    }
    if (p.style === 'grid') {
      var gAngle = Number(p.angle) || 0;
      var gxe = patternAxisExtent(p, 'x'), gye = patternAxisExtent(p, 'y');
      var gDims = (gxe ? 'extent X=' : 'dX=') + (p.xDist || 0) + ', ' + (gye ? (gxe ? 'Y=' : 'extent Y=') : 'dY=') + (p.yDist || 0);
      return 'Grid ' + (p.xCount || 1) + 'x' + (p.yCount || 1) + ' lines (' + gDims + ')' + (gAngle ? ' angle=' + gAngle + '°' : '');
    }
    var follow = p.style === 'circular-follow' || !!p.rotate;
    // Inside / Outside Radius: the edge distance asked for, which r gives.
    var edge = (p.radiusTo === 'inside' || p.radiusTo === 'outside') && p.radiusEdge != null ? ' (' + p.radiusTo + ' ' + p.radiusEdge + ')' : '';
    return 'Circular' + (follow ? ' (Path Direction)' : ' (Identical)') + ' n=' + (p.count || 1) +
           ' r=' + (p.radius || 0) + edge + ' start=' + (p.startAngle || 0) + '°' +
           (p.totalAngle != null && Number(p.totalAngle) !== 360 ? ' total=' + p.totalAngle + '°' : '');
  }

  // === HOLDING TABS =======================================================
  //
  // Tabs leave small bridges of material on the final passes of an
  // inner/outer profile so the part (or drop-out) stays attached.
  //
  // The profile is described as a list of segments along the tool path,
  // in work coordinates (already rotated):
  //   { type: 'line', x0, y0, x1, y1, len }
  //   { type: 'arc',  cx, cy, r, a0, a1, len }   (radians, CCW like G3)
  // On the tool path each tab spans tabWidth + bitDiameter: the cutter
  // takes a radius off each side, which leaves tabWidth of material at
  // the part. A tab may cover the start point (a rectangle's
  // middle-bottom tab does); the tabbed passes then start and end
  // lifted over it.

  // The tab settings to use, or null when tabs are off or don't apply.
  // An Inner (perimeter) cut no more than two bit widths across clears
  // the whole inside: no slug is left for tabs to hold, they'd only
  // leave bridges in it. Slots (their width), circles, rectangles and
  // ellipses (their narrower side); other shapes aren't checked.
  function innerLeavesNoSlug(params) {
    if (params.cutType !== 'inner' || !(params.bitDiameter > 0)) return false;
    var across = params.kind === 'rectangle' || params.kind === 'ellipse' ? Math.min(params.width, params.height)
      : params.slotType ? params.width
      : params.sides == null && !params.kind ? params.diameter : 0;
    return across > 0 && across <= 2 * params.bitDiameter + 1e-9;
  }

  function tabSettings(params) {
    var t = params.tabs;
    if (!t || (params.cutType || 'inner') === 'clearing' || innerLeavesNoSlug(params)) return null;
    var count = Math.floor(t.count || 0);
    if (!(count >= 1) || !(t.width > 0) || !(t.height > 0) || !(t.height < params.depth)) return null;
    return { count: count, width: t.width, height: t.height };
  }

  function tabsComment(tabs, unitsLabel) {
    return 'Tabs: ' + tabs.count + ' x ' + tabs.width + unitsLabel + ' wide, ' +
           tabs.height + unitsLabel + ' high';
  }

  // Depths of each pass. With tabTop set, a pass is added at exactly
  // tabTop so the tabs come out at the requested height.
  function depthLevels(depth, depthOfCut, tabTop) {
    var levels = [];
    var current = 0;
    while (current < depth - 1e-6) {
      var next = Math.min(depth, current + depthOfCut);
      if (tabTop != null && current < tabTop - 1e-6 && next > tabTop + 1e-6) levels.push(tabTop);
      levels.push(next);
      current = next;
    }
    return levels;
  }

  // Clearing rings further apart than r * (1 + cos(pi/n)) leave an island
  // between them in each corner (a triangle past 75% stepover, a square
  // past about 85%).
  function clearingRingStep(step, toolRadius, sides) {
    return Math.min(step, toolRadius * (1 + Math.cos(Math.PI / sides)));
  }

  function pushLine(segs, a, b) {
    var len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > 1e-9) segs.push({ type: 'line', x0: a.x, y0: a.y, x1: b.x, y1: b.y, len: len });
  }

  // Same path as emitRectanglePath: mid-bottom start, CCW.
  function rectangleSegments(geom) {
    var cx = geom.cx, cy = geom.cy;
    var rot = geom.rotationDeg || 0;
    var xR = cx + geom.halfW, xL = cx - geom.halfW;
    var yT = cy + geom.halfH, yB = cy - geom.halfH;
    var r = geom.cornerR;
    var segs = [];
    var px = cx, py = yB;
    function lineTo(x, y) {
      pushLine(segs, rotatePoint(cx, cy, px, py, rot), rotatePoint(cx, cy, x, y, rot));
      px = x; py = y;
    }
    function arcTo(x, y, ctrX, ctrY, startDeg) {
      var c = rotatePoint(cx, cy, ctrX, ctrY, rot);
      var a0 = (startDeg + rot) * Math.PI / 180;
      segs.push({ type: 'arc', cx: c.x, cy: c.y, r: r, a0: a0, a1: a0 + Math.PI / 2, len: r * Math.PI / 2 });
      px = x; py = y;
    }
    if (r <= 0) {
      lineTo(xR, yB); lineTo(xR, yT); lineTo(xL, yT); lineTo(xL, yB); lineTo(cx, yB);
      return segs;
    }
    var xRt = xR - r, xLt = xL + r, yTt = yT - r, yBt = yB + r;
    lineTo(xRt, yB); arcTo(xR, yBt, xRt, yBt, -90);
    lineTo(xR, yTt); arcTo(xRt, yT, xRt, yTt, 0);
    lineTo(xLt, yT); arcTo(xL, yTt, xLt, yTt, 90);
    lineTo(xL, yBt); arcTo(xLt, yB, xLt, yBt, 180);
    lineTo(cx, yB);
    return segs;
  }

  // Full circle from the rightmost point, CCW (as emitOneCircle cuts it).
  function circleSegments(geom) {
    var r = geom.pathRadius;
    return [{ type: 'arc', cx: geom.cx, cy: geom.cy, r: r, a0: 0, a1: 2 * Math.PI, len: 2 * Math.PI * r }];
  }

  function polygonSegments(geom) {
    if (geom.arcR > 0) return roundedPolygonSegments(geom.cx, geom.cy, geom.coreApothem, geom.arcR, geom.sides, geom.startAngle);
    var verts = polygonVertices(geom.cx, geom.cy, geom.pathRadius, geom.sides, geom.startAngle);
    var segs = [];
    for (var i = 0; i < verts.length; i++) pushLine(segs, verts[i], verts[(i + 1) % verts.length]);
    return segs;
  }

  // Tab spans along the path as [{start, end}] distances. Tabs that
  // would leave no cut between them are dropped, so the result can be
  // shorter than tabs.count (or empty).
  //
  // Evenly spaced tabs can land on a corner, where a tab is weak and
  // awkward to clean up. So each evenly spaced position picks the
  // straight edge it falls on (or the nearest one, from a corner arc),
  // and the tabs on each edge are then spread evenly along it: 4 tabs
  // on a rectangle give one in the middle of each side. A circle has
  // no straight edges and keeps the even spacing, as does any shape
  // whose edges are too short for their tabs.
  // A corner relief move counts as no length for tabs, so relief never
  // moves them (it isn't part of an edge, and adds no distance round).
  function tabLen(seg) { return seg.relief ? 0 : seg.len; }
  // `whole`: false to skip tabsWhole (the previews' outlines aren't the
  // bit's path), else the path's units per real unit (default 1).
  function tabIntervals(segs, tabs, bitDiameter, whole) {
    var total = 0;
    for (var i = 0; i < segs.length; i++) total += tabLen(segs[i]);
    var lift = tabs.width + bitDiameter;
    var n = tabs.count;
    while (n > 0 && lift >= total / n) n--;
    var nominal = [];
    for (var k = 0; k < n; k++) nominal.push((k + 0.5) * total / n);
    var centers = (n && tabsOnEdges(segs, nominal, lift, total)) || nominal;
    if (whole !== false) centers = tabsWhole(segs, centers, lift, total, bitDiameter / 2 * (whole || 1), tabs.width);
    // A tab across the start point is split into its two ends of the lap.
    var out = [];
    centers.forEach(function(c) {
      // An edge that wraps through the start can put a center before it.
      c = ((c % total) + total) % total;
      var a = c - lift / 2, b = c + lift / 2;
      if (a < 0) out.push({ start: a + total, end: total }, { start: 0, end: b });
      else if (b > total) out.push({ start: a, end: total }, { start: 0, end: b - total });
      else out.push({ start: a, end: b });
    });
    return out.sort(function(x, y) { return x.start - y.start; });
  }

  // The tabs that still hold once the full-depth passes are cut: across
  // the bit's path at a tab's middle, nothing comes within a bit radius
  // `r` of a full-depth stretch of the path; and most of the tab isn't
  // where the bit wraps round a sharp point (an arc of radius `r` about
  // it), as it would touch the part only at the point's tip. At a narrow
  // corner (a star's points and inner corners) a tab is cut through or
  // left on a tip; it's dropped, and the header says how many are left.
  // Checked again after a drop, as the dropped tab's stretch is then cut.
  function tabsWhole(segs, centers, lift, total, r, w) {
    if (!(r > 0) || !centers.length) return centers;
    function at(s, t) {
      if (s.type === 'line') return { x: s.x0 + (s.x1 - s.x0) * t, y: s.y0 + (s.y1 - s.y0) * t, tx: s.x1 - s.x0, ty: s.y1 - s.y0 };
      var a = s.a0 + (s.a1 - s.a0) * t, sg = s.a1 >= s.a0 ? 1 : -1;
      return { x: s.cx + s.r * Math.cos(a), y: s.cy + s.r * Math.sin(a), tx: -Math.sin(a) * sg, ty: Math.cos(a) * sg };
    }
    function across(c) {
      for (var i = 0, walked = 0; i < segs.length; i++) {
        var L = tabLen(segs[i]);
        if (L > 0 && (walked + L >= c || i === segs.length - 1)) {
          var q = at(segs[i], Math.min(1, (c - walked) / L)), tl = Math.hypot(q.tx, q.ty) || 1;
          return { x: q.x, y: q.y, nx: -q.ty / tl, ny: q.tx / tl, tip: segs[i].type === 'arc' && segs[i].r <= r * 1.02 };
        }
        walked += L;
      }
    }
    var keep = centers.map(function(c) { return ((c % total) + total) % total; });
    // The stretches of a segment, [from, to] in 0..1, within 2 r of a tab's
    // middle: nothing further off can come within r of a point across it.
    var mids = keep.map(across);
    function nearTabs(s, len) {
      var out = [];
      mids.forEach(function(c) {
        if (s.type === 'line') {
          var ux = s.x1 - s.x0, uy = s.y1 - s.y0, t = len > 0 ? ((c.x - s.x0) * ux + (c.y - s.y0) * uy) / (len * len) : 0;
          out.push([t - 2 * r / len, t + 2 * r / len]);
          return;
        }
        var sweep = s.a1 - s.a0, away = Math.hypot(c.x - s.cx, c.y - s.cy);
        if (Math.abs(away - s.r) > 2 * r) return;
        if (s.r <= 4 * r || !sweep) { out.push([0, 1]); return; }
        var a = Math.atan2(c.y - s.cy, c.x - s.cx) - s.a0, half = Math.asin(2 * r / s.r) / Math.abs(sweep);
        a -= 2 * Math.PI * Math.floor(a / (2 * Math.PI));
        for (var turn = -2; turn <= 1; turn++) out.push([(a + turn * 2 * Math.PI) / sweep - half, (a + turn * 2 * Math.PI) / sweep + half]);
      });
      return out.sort(function(p, q) { return p[0] - q[0]; });
    }
    // The path every quarter radius there, with each point's distance along
    // it. Only there: a big enough shape's whole path runs out of memory.
    var pts = [], d = 0;
    segs.forEach(function(s) {
      var len = s.type === 'line' ? Math.hypot(s.x1 - s.x0, s.y1 - s.y0) : s.r * Math.abs(s.a1 - s.a0);
      var m = Math.max(1, Math.ceil(len / (r / 4))), next = 0;
      nearTabs(s, len).forEach(function(span) {
        for (var i = Math.max(next, Math.floor(span[0] * m)), end = Math.min(m, Math.ceil(span[1] * m)); i <= end; i++) {
          var q = at(s, i / m);
          pts.push({ x: q.x, y: q.y, d: d + tabLen(s) * i / m, relief: !!s.relief });
          next = i + 1;
        }
      });
      d += tabLen(s);
    });
    for (var pass = 0; pass < centers.length; pass++) {
      var full = pts.filter(function(p) {
        return p.relief || !keep.some(function(c) { var g = Math.abs(p.d - c) % total; return Math.min(g, total - g) < lift / 2; });
      });
      var kept = keep.filter(function(c) {
        var onTips = 0;
        for (var t = 0; t <= 8; t++) if (across((((c - w / 2 + w * t / 8) % total) + total) % total).tip) onTips++;
        if (onTips > 4) return false;
        var x = across(c);
        for (var k = -3; k <= 3; k++) {
          var px = x.x + x.nx * r * k / 3.3, py = x.y + x.ny * r * k / 3.3;
          for (var j = 0; j < full.length; j++) if (Math.hypot(full[j].x - px, full[j].y - py) < r * 0.97) return false;
        }
        return true;
      });
      if (kept.length === keep.length) break;
      keep = kept;
    }
    return keep;
  }

  // Straight runs of the path as { start, end } distances. Collinear
  // neighbours are merged, including the last line into the first when
  // the path starts mid-edge (a rectangle's bottom edge then runs from a
  // negative start, i.e. it wraps through the start point).
  function straightEdges(segs, total) {
    var edges = [];
    var d = 0;
    function dir(s) { return { x: (s.x1 - s.x0) / s.len, y: (s.y1 - s.y0) / s.len }; }
    function collinear(a, b) {
      return Math.abs(a.x * b.y - a.y * b.x) < 1e-6 && a.x * b.x + a.y * b.y > 0;
    }
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (s.type === 'line' && !s.relief) {
        var last = edges[edges.length - 1];
        if (last && Math.abs(last.end - d) < 1e-9 && collinear(last.dir, dir(s))) {
          last.end += s.len;
        } else {
          edges.push({ start: d, end: d + s.len, dir: dir(s) });
        }
      }
      d += tabLen(s);
    }
    if (edges.length > 1) {
      var first = edges[0], tail = edges[edges.length - 1];
      if (first.start < 1e-9 && Math.abs(tail.end - total) < 1e-9 && collinear(tail.dir, first.dir)) {
        first.start = tail.start - total;
        edges.pop();
      }
    }
    return edges;
  }

  // Tab centers spread along straight edges, or null to keep the even
  // spacing. Each edge gets a share of the tabs by its length (largest
  // remainder); ties go to the edges the evenly spaced positions fall
  // on, so 3 tabs on a hexagon take every other side. Centers can be
  // negative on an edge that wraps through the start point.
  function tabsOnEdges(segs, nominal, lift, total) {
    var edges = straightEdges(segs, total);
    if (!edges.length) return null;
    var hits = edges.map(function() { return 0; });
    nominal.forEach(function(c) {
      var best = -1, bestDist = Infinity;
      for (var e = 0; e < edges.length; e++) {
        // Distance from c to the edge, also trying c one lap back for
        // an edge that wraps through the start.
        var cs = [c, c - total];
        for (var j = 0; j < 2; j++) {
          var dist = Math.max(edges[e].start - cs[j], 0, cs[j] - edges[e].end);
          if (dist < bestDist - 1e-9) { bestDist = dist; best = e; }
        }
      }
      hits[best]++;
    });
    var straight = 0;
    edges.forEach(function(edge) { straight += edge.end - edge.start; });
    var quota = edges.map(function(edge) { return nominal.length * (edge.end - edge.start) / straight; });
    var counts = quota.map(function(q) { return Math.floor(q + 1e-9); });
    var left = nominal.length - counts.reduce(function(a, b) { return a + b; }, 0);
    var order = edges.map(function(edge, i) { return i; }).sort(function(a, b) {
      var rem = (quota[b] - counts[b]) - (quota[a] - counts[a]);
      if (Math.abs(rem) > 1e-9) return rem;
      return (hits[b] - hits[a]) || (a - b);
    });
    for (var o = 0; o < left; o++) counts[order[o]]++;
    var centers = [];
    for (var e = 0; e < edges.length; e++) {
      var k = counts[e];
      var len = edges[e].end - edges[e].start;
      if (!k) continue;
      if (k * lift >= len) return null;
      for (var i = 0; i < k; i++) {
        centers.push(edges[e].start + (i + 0.5) * len / k);
      }
    }
    return centers;
  }

  // toFixed without "-0.000" for values that round to zero.
  function fixed(v, dp) {
    var str = v.toFixed(dp);
    return /^-0\.0*$/.test(str) ? str.slice(1) : str;
  }

  // Emit the part of `seg` from distance s to e along it.
  // Corner relief (params.cornerRelief, Inner cuts on Rectangle and
  // Polygon): a round bit can't reach into a sharp inside corner, so at
  // each corner of a closed lap of straight lines the bit runs out and
  // back far enough for its edge to reach the shape's corner, or the
  // typed Corner Radius when that's smaller than the bit's radius.
  //   dogbone  out along the corner's bisector
  //   tbone    straight on along one edge, so only the other wall is
  //            notched: the longer edge (the more horizontal one, then the
  //            one sloping up to the right, when they're equal). With
  //            pinwheel (Polygon), every edge runs on past its end in the
  //            cut's direction instead, all the way round.
  // Corners are the lap's left turns (laps run CCW).
  function cornerRelief(params) {
    var cut = params.cutType || 'inner', style = params.cornerRelief;
    return (style === 'dogbone' || style === 'tbone') && (cut === 'inner' || cut === 'clearing') &&
      Math.max(0, params.cornerRadius || 0) < (params.bitDiameter || 0) / 2 ? style : null;
  }
  // The way a Rectangle's T-bones run when params.tboneAlong says:
  // along its Width or its Height, turned with the shape. Else null,
  // and they run along the longer edge.
  function tboneAxis(params, rotationDeg) {
    var along = params.tboneAlong;
    if (along !== 'width' && along !== 'height') return null;
    var a = ((rotationDeg || 0) + (along === 'height' ? 90 : 0)) * Math.PI / 180;
    return { x: Math.cos(a), y: Math.sin(a) };
  }
  function cornerReliefSegments(segs, style, toolRadius, cornerRadius, pinwheel, axis) {
    var reach = toolRadius - Math.max(0, cornerRadius || 0);
    var n = segs.length, out = [];
    function dir(s) { return { x: (s.x1 - s.x0) / s.len, y: (s.y1 - s.y0) / s.len }; }
    function straightOn(s, t) {
      if (s.type !== 'line' || t.type !== 'line') return false;
      var p = dir(s), q = dir(t);
      return Math.abs(p.x * q.y - p.y * q.x) < 1e-9 && p.x * q.x + p.y * q.y > 0;
    }
    // A whole edge's length, across the lap's start where one is split.
    function edgeLen(k) {
      var len = segs[k].len;
      for (var f = 1; f < n && straightOn(segs[(k + f - 1) % n], segs[(k + f) % n]); f++) len += segs[(k + f) % n].len;
      for (var b = 1; b < n && straightOn(segs[(k - b + n) % n], segs[(k - b + 1 + n) % n]); b++) len += segs[(k - b + n) % n].len;
      return len;
    }
    for (var i = 0; i < n; i++) {
      var a = segs[i], b2 = segs[(i + 1) % n];
      out.push(a);
      if (a.type !== 'line' || b2.type !== 'line' || !(reach > 0)) continue;
      var u = dir(a), v = dir(b2);
      if (u.x * v.y - u.y * v.x < 1e-9) continue;
      // Half the corner's inside angle, from the turn.
      var sinHalf = Math.sqrt((1 + u.x * v.x + u.y * v.y) / 2);
      var cosHalf = Math.sqrt((1 - u.x * v.x - u.y * v.y) / 2);
      var d, m;
      if (style === 'tbone') {
        var la = edgeLen(i), lb = edgeLen((i + 1) % n);
        // Longer edge; then the more horizontal; then the one sloping up to
        // the right, so the choice doesn't depend on the lap's direction.
        var alongIn = pinwheel ? true
        : axis ? Math.abs(u.x * axis.x + u.y * axis.y) > Math.abs(v.x * axis.x + v.y * axis.y)
        : Math.abs(la - lb) > 1e-9 ? la > lb
          : Math.abs(Math.abs(u.x) - Math.abs(v.x)) > 1e-9 ? Math.abs(u.x) > Math.abs(v.x)
          : u.x * u.y > 0;
        d = reach * cosHalf / sinHalf;
        m = alongIn ? u : { x: -v.x, y: -v.y };
      } else {
        d = reach * (1 / sinHalf - 1);
        var bx = u.x - v.x, by = u.y - v.y, bl = Math.hypot(bx, by);
        if (!(bl > 1e-9)) continue;
        m = { x: bx / bl, y: by / bl };
      }
      if (!(d > 1e-6)) continue;
      var corner = { x: a.x1, y: a.y1 }, tip = { x: a.x1 + m.x * d, y: a.y1 + m.y * d };
      // Marked, so tabs aren't placed by them: a T-bone runs on in line
      // with its edge and would otherwise count as part of it.
      pushLine(out, corner, tip);
      out[out.length - 1].relief = true;
      pushLine(out, tip, corner);
      out[out.length - 1].relief = true;
    }
    return out;
  }

  // Down from fromZ to toZ along the path from distance `at` (at most
  // maxLen of it) and back to where it began, no steeper than rampSlope,
  // in place of a plunge. Back and forth more than once when that's too
  // short, up to 8 times and steeper after that; a plunge when there's
  // hardly any room.
  var rampSlope = Math.tan(5 * Math.PI / 180);
  var minRamp = isImperial ? 0.04 : 1;
  function rampIn(lines, segs, fromZ, toZ, maxLen, feedRate, plungeFeedRate, at) {
    at = at || 0;
    var drop = fromZ - toZ;
    var room = -at;
    for (var i = 0; i < segs.length; i++) room += segs[i].len;
    room = Math.min(room, maxLen);
    var len = Math.min(room, drop / (2 * rampSlope));
    var trips = Math.min(8, Math.ceil(drop / (2 * len * rampSlope) - 1e-9));
    lines.push('G1 Z' + fromZ.toFixed(3) + ' F' + plungeFeedRate);
    if (drop <= 1e-9) return;
    if (room < minRamp || straightIn) {
      lines.push('G1 Z' + toZ.toFixed(3) + ' F' + plungeFeedRate);
      return;
    }
    var out = [], back = [], pos = 0;
    for (var k = 0; k < segs.length && pos < at + len - 1e-9; k++) {
      var s = Math.max(0, at - pos), e = Math.min(segs[k].len, at + len - pos);
      pos += segs[k].len;
      if (e - s < 1e-9) continue;
      out.push({ seg: segs[k], s: s, e: e });
      back.unshift({ seg: reverseSeg(segs[k]), s: segs[k].len - e, e: segs[k].len - s });
    }
    var z = fromZ, perLen = drop / (2 * trips * len), rampFeed = slopeFeed(perLen, feedRate, plungeFeedRate), feed = ' F' + rampFeed;
    for (var t = 0; t < trips; t++) {
      [out, back].forEach(function(pieces, half) {
        pieces.forEach(function(p, j) {
          z -= (p.e - p.s) * perLen;
          var last = t === trips - 1 && half === 1 && j === pieces.length - 1;
          emitSegmentPiece(lines, p.seg, p.s, p.e, ' Z' + (last ? toZ : z).toFixed(3) + feed);
          feed = '';
        });
      });
    }
    if (rampFeed !== feedRate) lines.push('F' + feedRate);
  }

  // The feed along a ramp of this slope (drop per length) that lowers Z
  // no faster than the plunge rate.
  // A circle's helix on a radius under half the bit's: the bit's bottom
  // covers the hole's middle all the way down, so it's plunging, and the
  // ramp's 5 degrees only slow it (a small circle can't be run at the feed
  // either: the machine's acceleration caps it near sqrt(a * r)). Its slope
  // brings Z down at the Plunge Rate (never faster than the feed, as the
  // ramp it replaces) at the speed the machine reaches on that circle
  // (params.machineAccelMm, mm/s2; the feed when unknown);
  // steeper than 45 degrees it goes straight down instead. Not for a
  // compression or down-cut bit (params.bitCut): its chips go down, and in
  // a narrow hole they pack under it, so it keeps the ramp.
  function narrowHelix(params, pathRadius) {
    return pathRadius > 0 && pathRadius < params.bitDiameter / 4;
  }
  function packsChips(params) {
    return params.bitCut === 'compression' || params.bitCut === 'down';
  }
  function helixSlope(params, pathRadius) {
    if (!narrowHelix(params, pathRadius) || packsChips(params) || !(params.plungeFeedRate > 0) || !(params.feedRate > 0)) return rampSlope;
    var k = isImperial ? 25.4 : 1, v = params.feedRate;
    if (params.machineAccelMm > 0) v = Math.min(v, Math.sqrt(params.machineAccelMm * pathRadius * k) * 60 / k);
    return Math.max(rampSlope, Math.min(params.plungeFeedRate, params.feedRate) / v);
  }

  function slopeFeed(slope, feedRate, plungeFeedRate) {
    if (slope <= rampSlope * 1.001) return feedRate;
    return Math.max(1, Math.min(feedRate, Math.round(plungeFeedRate * Math.sqrt(1 + slope * slope) / slope)));
  }

  function reverseSeg(seg) {
    if (seg.type === 'line') return { type: 'line', x0: seg.x1, y0: seg.y1, x1: seg.x0, y1: seg.y0, len: seg.len };
    var sg = seg.dir === -1 ? -1 : 1, a = seg.a0 + sg * seg.len / seg.r;
    return { type: 'arc', cx: seg.cx, cy: seg.cy, r: seg.r, a0: a, a1: seg.a0, len: seg.len, dir: -sg };
  }

  // Which way round a closed cut goes. Every lap is built counter-
  // clockwise: with the spindle clockwise (M3) that's a climb cut inside
  // a shape (the wall on the bit's right) and a conventional cut around a
  // part. params.cutDirection ('climb' | 'conventional') asks for one, so
  // the lap is cut clockwise where that needs it. Without it (programs
  // from before the setting) every lap stays counter-clockwise. A
  // centre-line cut has a wall on each side and isn't turned.
  function cutsClockwise(params, cutType) {
    var d = params && params.cutDirection, t = cutType || (params && params.cutType) || 'inner';
    if ((d !== 'climb' && d !== 'conventional') || t === 'center') return false;
    return (t === 'outer') === (d === 'climb');
  }
  // The same closed lap the other way round, from the same start point.
  function lapWay(segs, cw) {
    if (!cw || !segs) return segs;
    return segs.slice().reverse().map(function(s) {
      var r = reverseSeg(s);
      if (s.relief) r.relief = true;
      return r;
    });
  }
  // The tab spans (tabIntervals) of that lap: the same places, measured
  // the other way round.
  function tabsWay(intervals, segs, cw) {
    if (!cw) return intervals;
    var total = 0;
    for (var i = 0; i < segs.length; i++) total += tabLen(segs[i]);
    return intervals.map(function(t) { return { start: total - t.end, end: total - t.start }; })
      .sort(function(x, y) { return x.start - y.start; });
  }
  function arcWord(cw) { return cw ? 'G2' : 'G3'; }

  function emitSegmentPiece(lines, seg, s, e, feedSuffix) {
    if (seg.type === 'line') {
      var f = e / seg.len;
      lines.push('G1 X' + fixed(seg.x0 + (seg.x1 - seg.x0) * f, xyDp) +
                 ' Y' + fixed(seg.y0 + (seg.y1 - seg.y0) * f, xyDp) + feedSuffix);
      return;
    }
    // dir -1: a clockwise arc (angles decrease), written as G2.
    var sg = seg.dir === -1 ? -1 : 1;
    var as = seg.a0 + sg * s / seg.r, ae = seg.a0 + sg * e / seg.r;
    var sx = seg.cx + seg.r * Math.cos(as), sy = seg.cy + seg.r * Math.sin(as);
    lines.push((sg < 0 ? 'G2' : 'G3') + ' X' + fixed(seg.cx + seg.r * Math.cos(ae), 5) +
               ' Y' + fixed(seg.cy + seg.r * Math.sin(ae), 5) +
               ' I' + fixed(seg.cx - sx, 5) + ' J' + fixed(seg.cy - sy, 5) + feedSuffix);
  }

  // One lap of the path at cutZ, rising to tabZ over each tab and ramping
  // back down off it. The lap makes its own entry at the start point: a
  // ramp down from fromZ, or only a drop to tabZ (into the cut already
  // made) when a tab covers the start; the lap then also ends lifted.
  function emitTabbedLap(lines, segs, intervals, cutZ, tabZ, feedRate, plungeFeedRate, fromZ) {
    var dist = 0, real = 0, total = 0;
    for (var q = 0; q < segs.length; q++) total += tabLen(segs[q]);
    var inTab = null;
    var needFeed = true;
    if (fromZ != null && intervals[0].start > 1e-9) {
      rampIn(lines, segs, fromZ, cutZ, intervals[0].start, feedRate, plungeFeedRate);
      inTab = false;
    }
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i];
      var cuts = [0, seg.len];
      for (var j = 0; j < intervals.length && !seg.relief; j++) {
        var edges = [intervals[j].start - dist, intervals[j].end - dist];
        for (var k = 0; k < 2; k++) {
          if (edges[k] > 1e-9 && edges[k] < seg.len - 1e-9) cuts.push(edges[k]);
        }
      }
      cuts.sort(function(a, b) { return a - b; });
      for (var c = 0; c < cuts.length - 1; c++) {
        var s = cuts[c], e = cuts[c + 1];
        if (e - s < 1e-9) continue;
        var mid = dist + tabLen(seg) * (s + e) / 2 / seg.len;
        var tab = false;
        for (var t = 0; t < intervals.length; t++) {
          if (mid > intervals[t].start && mid < intervals[t].end) tab = true;
        }
        if (tab !== inTab) {
          if (inTab) {
            // Down off a tab: a ramp up to the next tab (or the lap's end).
            var nextTab = total;
            for (var u = 0; u < intervals.length; u++) {
              if (intervals[u].start > mid + 1e-9) { nextTab = intervals[u].start; break; }
            }
            // From the last pass's floor: above it is cut already.
            rampIn(lines, segs, fromZ != null ? Math.min(tabZ, fromZ) : tabZ, cutZ, nextTab - (dist + tabLen(seg) * s / seg.len), feedRate, plungeFeedRate, real + s);
          } else {
            lines.push('G1 Z' + (tab ? tabZ : cutZ).toFixed(3) + ' F' + plungeFeedRate + (tab ? ' ; Tab' : ''));
          }
          inTab = tab;
          needFeed = true;
        }
        emitSegmentPiece(lines, seg, s, e, needFeed ? ' F' + feedRate : '');
        needFeed = false;
      }
      dist += tabLen(seg);
      real += seg.len;
    }
  }

  // Header comment and warning lines for a profile's tabs.
  function tabHeaderNotes(params, segs, extras) {
    var tabs = tabSettings(params);
    if (!tabs) return [];
    extras.push(tabsComment(tabs, isImperial ? 'inch' : 'mm'));
    var fit = tabIntervals(segs, tabs, params.bitDiameter).length;
    if (fit >= tabs.count) return [];
    return [fit
      ? '(WARNING: only ' + fit + ' of ' + tabs.count + ' tabs fit; using ' + fit + ')'
      : '(WARNING: tabs too wide for this path; no tabs cut)'];
  }

  // === RECTANGLE ==========================================================
  //
  // Cuts the rectangle perimeter as a CCW loop, one full lap per depth
  // pass. Corner radius > 0 turns each corner into a G3 quarter-arc
  // between tangent points; radius 0 uses hard right-angle G1 corners.
  //
  // For "inner" cut the tool path is inset by bitDiameter/2 so the
  // finished pocket is exactly `width` × `height`. For "outer" the tool
  // path is offset outward so the finished part is `width` × `height`.
  // "clearing" is a separate generator below — this handles just the
  // single-perimeter passes.
  //
  // Start point is the midpoint of the bottom edge (safely away from
  // any corner), first plunge happens there, then the lap goes CCW.
  // Origin on a corner of the first copy ('corner:N', 1-based in cut
  // order) or the shape's own center ('shape-center'), as picked by
  // tapping the Rectangle / Polygon preview. A corner is where the two
  // edges meet, even when the corners are rounded (the point found by
  // probing two edges). Any other origin is a point of the pattern's
  // box, as before. A corner the shape no longer has falls back to
  // center.
  function resolveShapeOrigin(params, positions, bbox, corners) {
    var placed = resolveShapeOriginPoint(params, positions, bbox, corners), sh = insetShift(params.inset);
    // The header names the shift (the shape center and a corner have no note of their own).
    return sh ? { shift: { x: placed.shift.x + sh.x, y: placed.shift.y + sh.y },
             label: /shifted/.test(placed.label) ? placed.label : placed.label + insetNote(params.origin, params.inset) } : placed;
  }
  function resolveShapeOriginPoint(params, positions, bbox, corners) {
    var origin = params.origin || 'center';
    var p0 = positions[0];
    if (origin === 'shape-center') return { shift: { x: -p0.x, y: -p0.y }, label: 'shape center' };
    var m = /^corner:(\d+)$/.exec(origin);
    var note = '';
    if (m) {
      var c = corners(p0.rotDeg || 0)[+m[1] - 1];
      if (c) return { shift: { x: -(p0.x + c.x), y: -(p0.y + c.y) }, label: 'corner ' + m[1] };
      origin = 'center';
      note = ' (picked corner not on shape)';
    }
    return { shift: computePatternAnchorShift(origin, positions, bbox, params.inset), label: origin + note + insetNote(origin, params.inset) };
  }

  // A copy's corners about its own center, for a turn of rot degrees
  // (the pattern's turn; Rectangle's Start Angle is already in it).
  // Rectangle: front-left, front-right, back-right, back-left (CCW,
  // before turning), then the middles of the front, right, back and left
  // edges (corner:5-8). Polygon: its vertices in cut order.
  function rectangleCorners(params) {
    if (isConvexShape(params)) return trapezoidCorners(params);
    return function(rot) {
      var w = params.width / 2, h = params.height / 2;
      return [[-w, -h], [w, -h], [w, h], [-w, h], [0, -h], [w, 0], [0, h], [-w, 0]]
        .map(function(c) { return rotatePoint(0, 0, c[0], c[1], rot); });
    };
  }
  // Circle: the box points of the first copy, numbered as Rectangle's
  // (corners, then edge middles), so they can be X0 Y0 with a pattern on.
  function circleCorners(params) {
    return function() {
      var r = params.diameter / 2;
      return [[-r, -r], [r, -r], [r, r], [-r, r], [0, -r], [r, 0], [0, r], [-r, 0]]
        .map(function(c) { return { x: c[0], y: c[1] }; });
    };
  }
  // Keyhole: the same points of the box around the first keyhole, about
  // its plunge hole, then that box's center (corner:9).
  function keyholeCorners(params) {
    return function(rot) {
      var b = keyholeBbox(params, (params.startAngleDeg || 0) + rot);
      var mx = (b.minX + b.maxX) / 2, my = (b.minY + b.maxY) / 2;
      return [[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY],
              [mx, b.minY], [b.maxX, my], [mx, b.maxY], [b.minX, my], [mx, my]]
        .map(function(c) { return { x: c[0], y: c[1] }; });
    };
  }
  function polygonCorners(params) {
    if (params.kind === 'star') {
      // A star's points, then the corners between them.
      return function(rot) {
        var v = starVertices(params), tips = [], valleys = [];
        v.forEach(function(p, i) { (i % 2 ? valleys : tips).push(rotatePoint(0, 0, p.x, p.y, rot)); });
        return tips.concat(valleys);
      };
    }
    return function(rot) {
      var radius = params.radius != null ? params.radius : (params.diameter || 0) / 2;
      var sides = Math.max(3, Math.min(12, Math.floor(params.sides || 6)));
      var start = Math.PI / sides - Math.PI / 2 + ((params.startAngleDeg || 0) + rot) * Math.PI / 180;
      return polygonVertices(0, 0, radius, sides, start);
    };
  }

  // Where X0 Y0 sits relative to the first copy's center (Keyhole: its
  // plunge hole), in machine units, worked out exactly as the program
  // does. The previews draw their origin crosshair from it.
  function shapeOriginOffset(shape, params) {
    var positions = computePatternPositions(params.pattern);
    var shift;
    if (shape === 'rectangle') {
      positions = withShapeTurn(positions, params.startAngleDeg);
      shift = resolveShapeOrigin(params, positions, concentricBbox(rectangleShapeBbox(params), concentricPlanFor('rectangle', params), 'rectangle'), rectangleCorners(params)).shift;
    } else if (shape === 'polygon') {
      shift = resolveShapeOrigin(params, positions, concentricBbox(polygonShapeBbox(params), concentricPlanFor('polygon', params), 'polygon'), polygonCorners(params)).shift;
    } else if (shape === 'circle') {
      shift = resolveShapeOrigin(params, positions, concentricBbox(circleShapeBbox(params), concentricPlanFor('circle', params), 'circle'), circleCorners(params)).shift;
    } else if (shape === 'slot') {
      var cl = slotCenterline(params);
      if (slotProblem(params, cl, slotHalfWidth(params))) return { x: 0, y: 0 };
      var op = slotOriginParts(params, cl);
      shift = resolveShapeOrigin(params, positions, op.bbox, op.corners).shift;
    } else if (shape === 'keyhole') {
      var startDeg = params.startAngleDeg || 0;
      shift = (params.origin || 'hole') === 'hole' ? { x: 0, y: 0 } : resolveKeyholeOrigin(params, positions).shift;
    } else {
      return { x: 0, y: 0 };
    }
    return { x: -shift.x - positions[0].x, y: -shift.y - positions[0].y };
  }

  // On an inner or clearing cut a corner can't be tighter than the bit's
  // own radius; when the typed Corner Radius is smaller, the header says
  // what the bit leaves. The path itself is unchanged (sharp, so the bit
  // rounds the corner).
  function bitCornerNote(params, unitsLabel) {
    var cut = params.cutType || 'inner';
    var bitR = (params.bitDiameter || 0) / 2;
    if ((cut !== 'inner' && cut !== 'clearing') || !(bitR > (params.cornerRadius || 0))) return '';
    var relief = cornerRelief(params);
    if (relief) return relief === 'tbone' ? ', T-bone corners' : ', dog-bone corners';
    return ' (the bit leaves ' + parseFloat(bitR.toFixed(4)) + unitsLabel + ')';
  }

  // Rectangle Start Angle: every copy is turned by `deg` about its own
  // center, on top of any turn the pattern gives it. The emitters,
  // tabs and anchor shift already handle a per-copy rotation.
  function withShapeTurn(positions, deg) {
    var turn = Number(deg) || 0;
    if (!turn) return positions;
    return positions.map(function(p) {
      return { x: p.x, y: p.y, rotDeg: (p.rotDeg || 0) + turn };
    });
  }

  function generateRectangleProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) {
      return isConvexKind(params) ? generateTrapezoidChamferProgram(params) : generateRectangleChamferProgram(params);
    }
    if (params.triangle || isSmoothKind(params) || isTrapezoid(params)) return generateTrapezoidProgram(params);
    if ((params.cutType || 'inner') === 'clearing') {
      return generateRectangleClearingProgram(params);
    }
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = withShapeTurn(computePatternPositions(params.pattern), params.startAngleDeg);
    var baseGeom = computeRectangleGeom(params);
    var concentric = concentricPlan(params, 'rectangle', concentricFits('rectangle'));
    var rectBox = concentricBbox(rectangleShapeBbox(params), concentric, 'rectangle');

    var extras = [
      'Size: ' + params.width + unitsLabel + ' x ' + params.height + unitsLabel,
      'Corner Radius: ' + (params.cornerRadius || 0) + unitsLabel + bitCornerNote(params, unitsLabel) +
        (Number(params.startAngleDeg) ? ', Start Angle: ' + Number(params.startAngleDeg) + '°' : ''),
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Origin: ' + resolveShapeOrigin(params, positions, rectBox, rectangleCorners(params)).label
    ];
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    extras.push.apply(extras, concentricNotes(params, concentric, unitsLabel));
    var tabNotes = tabHeaderNotes(params, rectangleSegments(baseGeom), extras);

    var lines = programHeader(params, {
      shapeLabel: 'Rectangle' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (baseGeom.halfW <= 0 || baseGeom.halfH <= 0) {
      lines.push('(WARNING: shape smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, tabNotes);
    lines.push.apply(lines, startupBlock(params));

    // Origin is applied to the WHOLE pattern's aggregate bounding box,
    // not to each instance individually — see computePatternAnchorShift.
    var shift = resolveShapeOrigin(params, positions, rectBox, rectangleCorners(params)).shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      concentric.list.forEach(function(ec) {
        if (concentric.list.length > 1) lines.push(concentricComment(ec, concentric));
        emitOneRectangle(lines, ec.params, mx + ec.dx, my + ec.dy, (pos.rotDeg || 0) + ec.turn);
      });
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // Cut one rectangle at the given XY offset + optional rotation. Emits
  // the safe-Z hop, slow plunge start position, all depth passes, and a
  // final lift back to safe Z. Assumes header / startupBlock have
  // already run.
  function emitOneRectangle(lines, params, offsetX, offsetY, rotationDeg) {
    var geom = computeRectangleGeom(params, offsetX, offsetY, rotationDeg);
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;

    // Start point (mid-bottom) — rotated with the shape.
    var s0 = rotatePoint(geom.cx, geom.cy, geom.cx, geom.cy - geom.halfH, geom.rotationDeg);
    var startX = s0.x, startY = s0.y;
    lines.push('G0 X' + startX.toFixed(xyDp) + ' Y' + startY.toFixed(xyDp));
    var safeHeight = safeHopDelta.toFixed(3);
    lines.push('G0 Z' + safeHeight);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    lines.push('G0 Z' + slowPlungeStart);

    var tabs = tabSettings(params);
    var bones = cornerRelief(params) && geom.cornerR <= 0
      ? cornerReliefSegments(rectangleSegments(geom), cornerRelief(params), geom.toolRadius, params.cornerRadius, false, tboneAxis(params, geom.rotationDeg)) : null;
    var segs = tabs ? (bones || rectangleSegments(geom)) : null;
    var intervals = tabs ? tabIntervals(segs, tabs, params.bitDiameter) : [];
    var tabTop = intervals.length ? depth - tabs.height : null;
    if (cutsClockwise(params)) {
      intervals = tabsWay(intervals, segs || [], true);
      segs = lapWay(segs, true);
      bones = lapWay(bones || rectangleSegments(geom), true);
    }

    var levels = depthLevels(depth, depthOfCut, tabTop);
    for (var i = 0; i < levels.length; i++) {
      if (tabTop != null && levels[i] > tabTop + 1e-6) {
        emitTabbedLap(lines, segs, intervals, -levels[i], -tabTop, feedRate, plungeFeedRate, i ? -levels[i - 1] : 0);
        continue;
      }
      rampIn(lines, bones || rectangleSegments(geom), i ? -levels[i - 1] : 0, -levels[i], Infinity, feedRate, plungeFeedRate);
      if (bones) emitSegmentLap(lines, bones, feedRate);
      else emitRectanglePath(lines, geom, feedRate);
    }

    lines.push('G0 Z' + safeHeight);
  }

  // === RECTANGLE (CLEARING) ==============================================
  //
  // Pocket clearing: helical bore at pocket center, then expanding
  // concentric rectangles outward from center to boundary. Engagement
  // is bounded by the stepover distance (bitDiameter × stepoverPct/100)
  // on the straight sections; corners still see a temporary spike (a
  // trade-off vs true adaptive clearing that we accept for the plugin's
  // simple use case).
  //
  // Motion per depth pass:
  //   1. Helical descent (G3 CCW = climb-cut with a right-hand tool)
  //      at (cx + helixRadius, cy) from previous Z to next Z. Helix
  //      radius = 0.6 × toolRadius so the tool's own footprint sweeps
  //      the pocket center — no leftover pillar.
  //   2. G1 cutting transition from helix end to innermost rectangle's
  //      start point (short cut through uncleared material, done at
  //      plunge feed for safety).
  //   3. Cut concentric rectangles innermost → outermost. Between
  //      levels, a G1 cut at plunge feed steps outward by `step` in Y.
  //
  // Only the OUTERMOST level preserves the finished part's corner
  // radius; interior levels use sharp corners because they're roughing.
  //
  // For very tight pockets (helix wouldn't fit), the helix collapses
  // into a straight G1 plunge at the center.
  function generateRectangleClearingProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = withShapeTurn(computePatternPositions(params.pattern), params.startAngleDeg);
    var baseGeom = computeRectangleGeom(params);
    var stepoverPct = params.stepoverPct || 40;
    var step = params.bitDiameter * (stepoverPct / 100);

    var extras = [
      'Size: ' + params.width + unitsLabel + ' x ' + params.height + unitsLabel,
      'Corner Radius: ' + (params.cornerRadius || 0) + unitsLabel + bitCornerNote(params, unitsLabel) +
        (Number(params.startAngleDeg) ? ', Start Angle: ' + Number(params.startAngleDeg) + '°' : ''),
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Stepover: ' + stepoverPct + '% (' + step.toFixed(3) + unitsLabel + ')',
      straightEntry(params) ? null : 'Entry: helical bore then expanding outward',
      'Origin: ' + resolveShapeOrigin(params, positions, rectangleShapeBbox(params), rectangleCorners(params)).label
    ].filter(Boolean);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));

    var lines = programHeader(params, {
      shapeLabel: 'Rectangle (clearing)' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (baseGeom.halfW <= 0 || baseGeom.halfH <= 0) {
      lines.push('(WARNING: shape smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    if (step <= 0) {
      lines.push('(WARNING: stepover produced non-positive distance; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var shift = resolveShapeOrigin(params, positions, rectangleShapeBbox(params), rectangleCorners(params)).shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      emitOneRectangleClearing(lines, params, mx, my, step, pos.rotDeg);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // Emit one pocket-clearing instance at the given XY offset + optional
  // rotation. Header and startupBlock have already run.
  function emitOneRectangleClearing(lines, params, offsetX, offsetY, step, rotationDeg) {
    var base = computeRectangleGeom(params, offsetX, offsetY, rotationDeg);
    var cw = cutsClockwise(params);
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;

    // Build concentric levels outer→inner, then reverse so we cut
    // inner→outer. Only the outermost level keeps the finished corner
    // radius; interior levels go sharp.
    var levels = [];
    var offset = 0;
    var ringStep = clearingRingStep(step, base.toolRadius, 4);
    while (true) {
      var hW = base.halfW - offset;
      var hH = base.halfH - offset;
      if (hW <= 0 || hH <= 0) break;
      var cR = Math.max(0, base.cornerR - offset);
      cR = Math.min(cR, Math.min(hW, hH));
      levels.push({
        cx: base.cx, cy: base.cy, halfW: hW, halfH: hH, cornerR: cR,
        rotationDeg: base.rotationDeg
      });
      if (hW <= base.toolRadius && hH <= base.toolRadius) break;
      // A last level that would close up leaves the middle a bit radius in.
      var shortHalf = Math.min(hW, hH);
      offset += shortHalf - ringStep <= 1e-9 && shortHalf - base.toolRadius > 1e-9 ? shortHalf - base.toolRadius : ringStep;
    }
    levels.reverse();
    for (var li = 0; li < levels.length - 1; li++) {
      levels[li].cornerR = 0;
    }

    // Helix radius = 60% of toolRadius so the tool footprint sweeping
    // around the helix path covers the pocket center. Cap so it fits
    // inside the pocket. If cap forces it below 10% of toolRadius,
    // fall back to a plunge.
    var helixRadius = base.toolRadius * 0.6;
    helixRadius = Math.min(helixRadius, base.halfW - 0.001, base.halfH - 0.001);
    var useHelix = !straightIn && helixRadius > base.toolRadius * 0.1;
    if (!useHelix) helixRadius = 0;
    var helixStartX = base.cx + helixRadius;
    var helixStartY = base.cy;

    lines.push('G0 X' + helixStartX.toFixed(xyDp) + ' Y' + helixStartY.toFixed(xyDp));
    var safeHeight = safeHopDelta.toFixed(3);
    lines.push('G0 Z' + safeHeight);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    lines.push('G0 Z' + slowPlungeStart);

    var prevZ = parseFloat(slowPlungeStart);
    var currentDepth = 0;
    var maxPitchPerTurn = base.toolRadius * 0.5;

    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      var targetZ = -nextDepth;
      var descent = prevZ - targetZ;

      if (useHelix) {
        // Two semicircles per revolution — full-circle G2/G3 don't
        // always render as a helix in the visualizer.
        var numTurns = Math.max(1, Math.ceil(descent / maxPitchPerTurn));
        var pitchPerTurn = descent / numTurns;
        var helixLeftX = base.cx - helixRadius;
        var helixRightX = base.cx + helixRadius;
        for (var t = 0; t < numTurns; t++) {
          var midZ = prevZ - pitchPerTurn * t - pitchPerTurn / 2;
          var endZ = prevZ - pitchPerTurn * (t + 1);
          lines.push(arcWord(cw) + ' X' + helixLeftX.toFixed(5) + ' Y' + base.cy.toFixed(5) +
                     ' I' + (-helixRadius).toFixed(5) + ' J0' +
                     ' Z' + midZ.toFixed(3) + ' F' + plungeFeedRate);
          lines.push(arcWord(cw) + ' X' + helixRightX.toFixed(5) + ' Y' + base.cy.toFixed(5) +
                     ' I' + helixRadius.toFixed(5) + ' J0' +
                     ' Z' + endZ.toFixed(3) + ' F' + plungeFeedRate);
        }
      } else {
        lines.push('G1 Z' + targetZ.toFixed(3) + ' F' + plungeFeedRate);
      }

      if (levels.length > 0) {
        // G1 cut from helix end to innermost rect start. Level start
        // points rotate with the shape when Rotate Object is on.
        var inner = levels[0];
        var innerStart = rotatePoint(inner.cx, inner.cy,
                                     inner.cx, inner.cy - inner.halfH,
                                     inner.rotationDeg || 0);
        lines.push('G1 X' + innerStart.x.toFixed(xyDp) + ' Y' + innerStart.y.toFixed(xyDp) +
                   ' F' + plungeFeedRate);

        for (var i = 0; i < levels.length; i++) {
          var lvl = levels[i];
          if (i === levels.length - 1 && cornerRelief(params) && lvl.cornerR <= 0) {
            emitSegmentLap(lines, lapWay(cornerReliefSegments(rectangleSegments(lvl), cornerRelief(params), base.toolRadius, params.cornerRadius, false, tboneAxis(params, base.rotationDeg)), cw), feedRate);
          } else if (cw) {
            emitSegmentLap(lines, lapWay(rectangleSegments(lvl), cw), feedRate);
          } else {
            emitRectanglePath(lines, lvl, feedRate);
          }
          if (i < levels.length - 1) {
            var next = levels[i + 1];
            var nextStart = rotatePoint(next.cx, next.cy,
                                        next.cx, next.cy - next.halfH,
                                        next.rotationDeg || 0);
            lines.push('G1 X' + nextStart.x.toFixed(xyDp) + ' Y' + nextStart.y.toFixed(xyDp) +
                       ' F' + plungeFeedRate);
          }
        }
      }

      prevZ = targetZ;
      currentDepth = nextDepth;

      if (currentDepth < depth - 1e-6) {
        // A pen or knife would drag across the floor: lift first.
        if (straightIn) lines.push('G0 Z' + safeHeight);
        lines.push('G0 X' + helixStartX.toFixed(xyDp) + ' Y' + helixStartY.toFixed(xyDp));
      }
    }

    lines.push('G0 Z' + safeHeight);
  }

  // === CIRCLE =============================================================
  //
  // Full-circle perimeter cut: helical descent (two semicircles per
  // revolution, DOC per revolution) from safe Z down to target depth,
  // then one clean full circle at target depth to eliminate any
  // spiralling on the finished wall.
  //
  // Origin selectors match Rectangle (center of the bounding box).
  // For "inner" the tool path is inset by bitDiameter/2 so the finished
  // pocket has exactly `diameter`. For "outer" the path is offset out
  // so the finished part is `diameter`.
  function computeCircleGeom(params, offsetX, offsetY) {
    var diameter = params.diameter;
    var cutType = params.cutType || 'inner';
    var toolRadius = params.bitDiameter / 2;

    var pathRadius;
    if (cutType === 'inner' || cutType === 'clearing') {
      pathRadius = diameter / 2 - toolRadius;
    } else {
      pathRadius = diameter / 2 + toolRadius;
    }

    // Origin is handled by the pattern loop via computePatternAnchorShift;
    // this fn just centers the shape at the passed offset.
    return {
      cx: (offsetX || 0), cy: (offsetY || 0),
      pathRadius: pathRadius,
      toolRadius: toolRadius
    };
  }

  function generateCircleProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) {
      return generateCircleChamferProgram(params);
    }
    if ((params.cutType || 'inner') === 'clearing') {
      return generateCircleClearingProgram(params);
    }
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var baseGeom = computeCircleGeom(params);
    var concentric = concentricPlan(params, 'circle', concentricFits('circle'));

    var placed = resolveShapeOrigin(params, positions, concentricBbox(circleShapeBbox(params), concentric, 'circle'), circleCorners(params));
    var extras = [
      'Diameter: ' + params.diameter + unitsLabel,
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Origin: ' + placed.label
    ];
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    extras.push.apply(extras, concentricNotes(params, concentric, unitsLabel));
    var tabNotes = tabHeaderNotes(params, circleSegments(baseGeom), extras);

    var lines = programHeader(params, {
      shapeLabel: 'Circle' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (baseGeom.pathRadius <= NOTHING_EPS) {
      lines.push('(WARNING: circle smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, tabNotes);
    // Any of the holes (Concentric Copies' too) narrow enough to matter.
    if (!straightIn && packsChips(params) && concentric.list.some(function(ec) { return narrowHelix(ec.params, computeCircleGeom(ec.params).pathRadius); })) {
      lines.push('(WARNING: ' + (params.bitCut === 'down' ? 'down-cut' : 'compression') + ' bit in a narrow hole: chips pack, 5 deg ramp)');
    }
    lines.push.apply(lines, startupBlock(params));

    var shift = placed.shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + ')');
      }
      concentric.list.forEach(function(ec) {
        if (concentric.list.length > 1) lines.push(concentricComment(ec, concentric));
        emitOneCircle(lines, ec.params, mx + ec.dx, my + ec.dy);
      });
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOneCircle(lines, params, offsetX, offsetY) {
    var geom = computeCircleGeom(params, offsetX, offsetY);
    var cw = cutsClockwise(params);
    var cx = geom.cx, cy = geom.cy, pathRadius = geom.pathRadius;
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;

    // Position at rightmost point of tool path.
    lines.push('G0 X' + (cx + pathRadius).toFixed(xyDp) + ' Y' + cy.toFixed(xyDp));
    var safeHeight = safeHopDelta.toFixed(3);
    lines.push('G0 Z' + safeHeight);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    lines.push('G0 Z' + slowPlungeStart);

    // Helical descent: each revolution = two semicircles, one depth of
    // cut over one or more of them. This is a CUTTING motion (spiraling around the
    // perimeter while descending) so it uses the cutting feed rate, not
    // plunge rate — plunge rate is reserved for straight-Z entries.
    // With tabs, the helix stops at the top of the tabs; the passes
    // below that are flat tabbed laps entered by a plunge at the start.
    var tabs = tabSettings(params);
    var segs = tabs ? circleSegments(geom) : null;
    var intervals = tabs ? tabIntervals(segs, tabs, params.bitDiameter) : [];
    if (cw && segs) {
      intervals = tabsWay(intervals, segs, cw);
      segs = lapWay(segs, cw);
    }
    var tabTop = intervals.length ? depth - tabs.height : null;
    var levels = depthLevels(depth, depthOfCut, tabTop);

    var prevZ = parseFloat(slowPlungeStart);
    // A narrow hole's slope comes from the Plunge Rate (helixSlope); past
    // 45 degrees it plunges and cuts a lap at each depth, as straight entry.
    var hSlope = helixSlope(params, pathRadius), plunges = straightIn || hSlope > 1;
    for (var i = 0; i < levels.length; i++) {
      if (tabTop != null && levels[i] > tabTop + 1e-6) break;
      var targetZ = -levels[i];
      // As many turns as keep it to hSlope (a small hole has a short
      // lap), up to 64.
      var lap = 2 * Math.PI * pathRadius;
      if (lap < minRamp || plunges) {
        var narrowPlunge = !straightIn && lap >= minRamp;
        lines.push('G1 Z' + targetZ.toFixed(3) + ' F' + (narrowPlunge ? Math.min(plungeFeedRate, feedRate) : plungeFeedRate));
        prevZ = targetZ;
        // A tool that goes straight down cuts its lap at each depth; the
        // last one before the cleanup lap is that lap.
        var lastHere = i === levels.length - 1 || (tabTop != null && levels[i + 1] > tabTop + 1e-6);
        if (plunges && lap >= minRamp && !lastHere) {
          lines.push(arcWord(cw) + ' X' + (cx - pathRadius).toFixed(5) + ' Y' + cy.toFixed(5) +
                     ' I' + (-pathRadius).toFixed(5) + ' J0 F' + feedRate);
          lines.push(arcWord(cw) + ' X' + (cx + pathRadius).toFixed(5) + ' Y' + cy.toFixed(5) +
                     ' I' + pathRadius.toFixed(5) + ' J0');
        }
        continue;
      }
      var turns = Math.min(64, Math.max(1, Math.ceil((prevZ - targetZ) / (lap * hSlope) - 1e-9)));
      var helixFeed = ' F' + slopeFeed((prevZ - targetZ) / turns / lap, feedRate, plungeFeedRate);
      for (var h = 1; h <= turns; h++) {
        var endZ = prevZ + (targetZ - prevZ) * h / turns;
        var midZ = prevZ + (targetZ - prevZ) * (h - 0.5) / turns;
        // Top-half semicircle: (right, cy) → (left, cy), CCW.
        lines.push(arcWord(cw) + ' X' + (cx - pathRadius).toFixed(5) + ' Y' + cy.toFixed(5) +
                   ' I' + (-pathRadius).toFixed(5) + ' J0' +
                   ' Z' + midZ.toFixed(3) + helixFeed);
        // Bottom-half semicircle: (left, cy) → (right, cy), CCW.
        lines.push(arcWord(cw) + ' X' + (cx + pathRadius).toFixed(5) + ' Y' + cy.toFixed(5) +
                   ' I' + pathRadius.toFixed(5) + ' J0' +
                   ' Z' + (h === turns ? targetZ : endZ).toFixed(3) + helixFeed);
      }
      prevZ = targetZ;
    }

    // Final cleanup full-circle at target Z — removes spiral marks from
    // the descending pass.
    lines.push(arcWord(cw) + ' X' + (cx - pathRadius).toFixed(5) + ' Y' + cy.toFixed(5) +
               ' I' + (-pathRadius).toFixed(5) + ' J0 F' + feedRate);
    lines.push(arcWord(cw) + ' X' + (cx + pathRadius).toFixed(5) + ' Y' + cy.toFixed(5) +
               ' I' + pathRadius.toFixed(5) + ' J0');

    for (; i < levels.length; i++) {
      emitTabbedLap(lines, segs, intervals, -levels[i], -tabTop, feedRate, plungeFeedRate, i ? -levels[i - 1] : 0);
    }

    lines.push('G0 Z' + safeHeight);
  }

  // A chamfer on the top edge of a shape already cut, with a V-bit (the
  // Bit Diameter): inside a hole's edge, outside a part's. The tip goes
  // below the chamfer into the cut already made (the tip offset), so the
  // chamfer is cut by the V's flank, wider and faster than its weak tip:
  // up to 1 mm (0.04 in) lower, as far as keeps the tip above the cut's
  // bottom (Cut Depth; 0 is through: never lower than the chamfer is
  // deep, as the stock's bottom isn't known), the chamfer within 90% of
  // the V-bit's radius (its edge is weakest), in a hole no farther in
  // than its path can go (`inwardRoom`: a circle's radius, half a
  // rectangle's narrower side), and around a part the V's other side off
  // the slot's far wall (the Cut Bit made it). `inset` is how far the
  // tip's path sits from the shape's edge.
  function chamferPlan(params, inwardRoom) {
    var c = params.chamfer;
    var cutType = params.cutType || 'inner';
    var slope = Math.tan(c.angle / 2 * Math.PI / 180);
    var width = c.width, height = width / slope;
    var margin = isImperial ? 0.008 : 0.2;
    var outer = cutType === 'outer';
    var cutBit = chamferCutBit(params);
    var floor = c.cutDepth > 0 ? c.cutDepth : Infinity;
    var reach = params.bitDiameter / 2 * 0.9;
    var limits = [(reach - width) / slope, floor < Infinity ? floor - margin - height : height, isImperial ? 0.04 : 1];
    limits.push(outer ? (cutBit - margin - width) / (2 * slope) : inwardRoom / slope);
    var tipOffset = Math.max(0, Math.min.apply(null, limits));
    return {
      slope: slope, width: width, height: height, tipOffset: tipOffset, floor: floor,
      inset: tipOffset * slope, deepest: height + tipOffset,
      tooWide: width > reach,
      tooDeep: height > floor,
      noRoom: outer && !(cutBit > 0),
      // How far the V's other side reaches past the slot, into the waste.
      pastRoom: outer && cutBit > 0 ? Math.max(0, width + 2 * tipOffset * slope - cutBit) : 0
    };
  }

  // A path's sharp corners on the side the cut bit couldn't reach into (a
  // pocket's convex corners, a part's concave ones) rounded to `rho`: the
  // cut left them as round as its radius, and the tip, `rho` short of
  // that, follows the rounding instead of running into it. For shapes
  // whose Corner Radius can't do it (a star's corners, a pointed or
  // segmental arch's top); only turns over 15 degrees, so the short
  // straight moves a curve is cut as stay as they are.
  function roundCutCorners(segs, rho, outer) {
    var n = segs ? segs.length : 0;
    if (!(rho > 1e-9) || n < 2) return segs;
    var given = segs;
    // A path that starts in the middle of an edge: one edge again, so each
    // corner can take up to half of its edges.
    var last = segs[n - 1], first = segs[0];
    if (last.type === 'line' && first.type === 'line' &&
        Math.abs((last.x1 - last.x0) * (first.y1 - first.y0) - (last.y1 - last.y0) * (first.x1 - first.x0)) < 1e-9 * last.len * first.len &&
        (last.x1 - last.x0) * (first.x1 - first.x0) + (last.y1 - last.y0) * (first.y1 - first.y0) > 0) {
      var joined = [];
      pushLine(joined, { x: last.x0, y: last.y0 }, { x: first.x1, y: first.y1 });
      segs = joined.concat(segs.slice(1, n - 1));
      n = segs.length;
    }
    var trimStart = segs.map(function() { return 0; }), trimEnd = trimStart.slice(), arcs = [];
    for (var i = 0; i < n; i++) {
      var a = segs[i], b = segs[(i + 1) % n];
      if (a.type !== 'line' || b.type !== 'line') continue;
      var ux = (a.x1 - a.x0) / a.len, uy = (a.y1 - a.y0) / a.len, vx = (b.x1 - b.x0) / b.len, vy = (b.y1 - b.y0) / b.len;
      var cross = ux * vy - uy * vx, turn = Math.atan2(Math.abs(cross), ux * vx + uy * vy);
      if (turn < 15 * Math.PI / 180 || (outer ? cross > 0 : cross < 0)) continue;
      var sign = cross > 0 ? 1 : -1;
      var r = Math.min(rho, 0.49 * Math.min(a.len, b.len) / Math.tan(turn / 2));
      var t = r * Math.tan(turn / 2);
      trimEnd[i] = t; trimStart[(i + 1) % n] = t;
      var sx = a.x1 - ux * t, sy = a.y1 - uy * t;
      var cx = sx - sign * uy * r, cy = sy + sign * ux * r;
      var a0 = Math.atan2(sy - cy, sx - cx);
      arcs[i] = arcSeg(cx, cy, r, a0, a0 + sign * turn, sign);
    }
    if (!arcs.length) return given;
    var out = [];
    for (var k = 0; k < n; k++) {
      var seg = segs[k];
      if (seg.type === 'line' && (trimStart[k] || trimEnd[k])) {
        var dx = (seg.x1 - seg.x0) / seg.len, dy = (seg.y1 - seg.y0) / seg.len;
        pushLine(out, { x: seg.x0 + dx * trimStart[k], y: seg.y0 + dy * trimStart[k] },
                      { x: seg.x1 - dx * trimEnd[k], y: seg.y1 - dy * trimEnd[k] });
      } else out.push(seg);
      if (arcs[k]) out.push(arcs[k]);
    }
    return out;
  }

  // The bit the cut was made with (older settings called it Cut Width).
  function chamferCutBit(params) {
    var c = params.chamfer;
    return c.cutBit != null ? c.cutBit : (c.cutWidth || 0);
  }
  // A pocket's inside corners are as round as the bit that cut it, at
  // least: its path takes that radius, so the tip follows the real wall.
  // An ellipse has no corners.
  function chamferCorners(params) {
    if ((params.cutType || 'inner') === 'outer' || params.kind === 'ellipse') return params;
    return Object.assign({}, params, { cornerRadius: Math.max(params.cornerRadius || 0, chamferCutBit(params) / 2) });
  }

  function circleChamferPlan(params) {
    var R = params.diameter / 2, outer = (params.cutType || 'inner') === 'outer';
    var plan = chamferPlan(params, R);
    plan.pathRadius = outer ? R + plan.inset : R - plan.inset;
    if (params.chamfer.plunge && !outer && R > 0) plungeChamferPlan(plan, R, params.bitDiameter);
    return plan;
  }

  function rectangleChamferPlan(params) {
    return chamferPlan(chamferCorners(params), Math.min(params.width, params.height) / 2);
  }

  // A drilled hole's chamfer is a circle's, inside the Hole Diameter (the
  // Tool card holds the V-bit, not the drill).
  function drillChamferParams(params) {
    return Object.assign({}, params, { diameter: params.chamfer.holeDiameter, cutType: 'inner' });
  }
  function drillChamferPlan(params) {
    var plan = circleChamferPlan(drillChamferParams(params));
    plan.noHole = !(params.chamfer.holeDiameter > 0);
    return plan;
  }
  // Plunge (a hole, or an Inside circle): the V-bit straight down at its
  // center, like a countersink, until its cone meets the chamfer's outer
  // edge. The tip goes the hole's radius (over the V's slope) below the
  // chamfer, so the V-bit has to reach past the chamfer, and the hole has
  // to be that deep.
  function plungeChamferPlan(plan, R, bitDiameter) {
    var margin = isImperial ? 0.008 : 0.2;
    plan.plunge = true;
    plan.tipOffset = R / plan.slope;
    plan.inset = R;
    plan.pathRadius = 0;
    plan.deepest = plan.height + plan.tipOffset;
    plan.tooWide = R + plan.width > bitDiameter / 2 * 0.9;
    plan.tooDeep = plan.deepest + margin > plan.floor;
  }

  function polygonChamferPlan(params) {
    var radius = params.radius != null ? params.radius : (params.diameter || 0) / 2;
    var sides = Math.max(3, Math.min(12, Math.floor(params.sides || 6)));
    return chamferPlan(chamferCorners(params), radius * Math.cos(Math.PI / sides));
  }

  // Trapezoids, triangles, ellipses and arches: how far a pocket's path can
  // move in, found by halving (their outlines have no one formula for it).
  function trapezoidChamferPlan(params) {
    var problem = convexShapeProblem(params);
    var fits = function(d) { return !!computeTrapezoidGeom(Object.assign({}, params, { bitDiameter: 2 * d })).segs; };
    var lo = 0, hi = Math.max(params.width || 0, params.topWidth || 0, params.height || 0,
      params.triangle ? Math.max(params.triangle.base, params.triangle.left, params.triangle.right) : 0);
    if (!problem && fits(0)) {
      for (var i = 0; i < 30; i++) { var mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; }
    }
    var plan = chamferPlan(params, lo);
    plan.shapeProblem = problem || (fits(0) ? null : 'the shape has no outline');
    return plan;
  }

  // A star's chamfer follows its own outline at the inset. Inside its
  // corners the path goes round on an arc, so the chamfer's corners there
  // are rounded: a V-bit can't reach into a sharp inside corner.
  function starChamferPlan(params) {
    var valid = params.innerDiameter > 0 && params.innerDiameter < params.diameter;
    var lo = 0, hi = (params.diameter || 0) / 2;
    if (valid && (params.cutType || 'inner') !== 'outer') {
      for (var i = 0; i < 30; i++) { var mid = (lo + hi) / 2; if (starOutline(params, -mid)) lo = mid; else hi = mid; }
    }
    var plan = chamferPlan(params, lo);
    plan.shapeProblem = valid ? null : 'the inner diameter must be less than the diameter';
    return plan;
  }

  // A slot's chamfer runs around its sides at half its width, give or take
  // the inset. A Centre line slot is as wide as the bit that cut it, which
  // isn't the V-bit in the Tool card: it takes the Inner cut type and width.
  function slotChamferPlan(params) {
    var plan = chamferPlan(slotChamferParams(params), slotHalfWidth(slotChamferParams(params)));
    plan.centerSlot = (params.cutType || 'inner') === 'center' && !(chamferCutBit(params) > 0);
    return plan;
  }
  // A Centre line slot is as wide as the bit that cut it, the Cut Bit (the
  // Tool card holds the V-bit): chamfered as an Inside slot that wide.
  function slotChamferParams(params) {
    return (params.cutType || 'inner') === 'center' ? Object.assign({}, params, { cutType: 'inner', width: chamferCutBit(params) }) : params;
  }

  // A keyhole's chamfer runs round its opening at the surface: the plunge
  // hole (the keyhole bit's head) joined to the neck's slot. The Tool card
  // holds the V-bit, so the head and neck come from the Chamfer card; the
  // tip goes no farther into the neck than its middle.
  function keyholeChamferPlan(params) {
    var c = params.chamfer, head = c.keyholeBit || 0, neck = c.keyholeNeck || 0;
    var plan = chamferPlan(Object.assign({}, params, { cutType: 'inner' }), neck / 2);
    plan.noKeyhole = !(head > 0) || !(neck > 0) || neck >= head;
    return plan;
  }
  // The opening's outline at the tip's inset, CCW: the head's circle (radius
  // r) round the plunge hole (x, y) and the neck (half width w) out to the
  // slot's end, `len` along angleDeg. Only the circle when the neck's end
  // stays inside it; out to the end and back when the tip is in the neck's
  // middle.
  function keyholeOpening(x, y, angleDeg, len, r, w) {
    var a = angleDeg * Math.PI / 180, ux = Math.cos(a), uy = Math.sin(a), nx = -uy, ny = ux;
    var ex = x + len * ux, ey = y + len * uy, ca = Math.sqrt(Math.max(0, r * r - w * w)), segs = [];
    if (!(len + w > r)) return [arcSeg(x, y, r, a, a + Math.PI), arcSeg(x, y, r, a + Math.PI, a + 2 * Math.PI)];
    // A short slot: its end bulges out of the head's circle, joined where
    // the two circles cross, with no straight sides.
    if (!(len > ca) && w > 1e-6) {
      var px = (len * len + r * r - w * w) / (2 * len), py = Math.sqrt(Math.max(0, r * r - px * px));
      var hb = Math.atan2(py, px), eb = Math.atan2(py, px - len);
      return [arcSeg(ex, ey, w, a - eb, a + eb), arcSeg(x, y, r, a + hb, a - hb + 2 * Math.PI)];
    }
    if (!(w > 1e-6)) {
      pushLine(segs, { x: x + r * ux, y: y + r * uy }, { x: ex, y: ey });
      pushLine(segs, { x: ex, y: ey }, { x: x + r * ux, y: y + r * uy });
      segs.push(arcSeg(x, y, r, a, a + 2 * Math.PI));
      return segs;
    }
    var b = Math.asin(w / r);
    pushLine(segs, { x: x - w * nx + ca * ux, y: y - w * ny + ca * uy }, { x: ex - w * nx, y: ey - w * ny });
    segs.push(arcSeg(ex, ey, w, a - Math.PI / 2, a + Math.PI / 2));
    pushLine(segs, { x: ex + w * nx, y: ey + w * ny }, { x: x + w * nx + ca * ux, y: y + w * ny + ca * uy });
    segs.push(arcSeg(x, y, r, a + b, a - b + 2 * Math.PI));
    return segs;
  }

  // The chamfer plan for a shape's tab, or null where there's no chamfer.
  function chamferPlanFor(shape, params) {
    if (shape === 'circle') return circleChamferPlan(params);
    if (shape === 'drill') return drillChamferPlan(params);
    if (shape === 'slot') return slotChamferPlan(params);
    if (shape === 'keyhole') return keyholeChamferPlan(params);
    if (shape === 'cutter') return cutterChamferPlan(params);
    if (shape === 'polygon') return params.kind === 'star' ? starChamferPlan(params) : polygonChamferPlan(params);
    if (shape === 'rectangle') return isConvexKind(params) ? trapezoidChamferPlan(params) : rectangleChamferPlan(params);
    return null;
  }
  // The rectangle tab's kinds drawn by the trapezoid code.
  function isConvexKind(params) {
    return !!(params.triangle || isSmoothKind(params) || isTrapezoid(params));
  }

  // A chamfer program's header lines, and why it can't be cut (or null).
  function chamferComments(params, plan, what, originLabel) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var f = function(v) { return v.toFixed(isImperial ? 4 : 3); };
    return [
      'Chamfer: ' + f(plan.width) + unitsLabel + ' wide, ' + f(plan.height) + unitsLabel + ' deep, ' +
        ((params.cutType || 'inner') === 'outer' ? 'outside' : 'inside') + ' ' + what,
      'V-bit: ' + params.chamfer.angle + ' deg tip to tip, ' + params.bitDiameter + unitsLabel + ' across',
      'Tip offset: ' + f(plan.tipOffset) + unitsLabel + ' below the chamfer, into the ' + (plan.floor < Infinity ? f(plan.floor) + unitsLabel + ' deep' : 'through') + ' cut already made',
      'Deepest: Z-' + f(plan.deepest),
      (params.cutType || 'inner') === 'outer' ? 'Run it after the part is cut out, its slot clear' : 'Run it after the cut, with the hole cleared out: the V-bit reaches into it',
      'Origin: ' + originLabel
    ];
  }
  function chamferRefusal(plan) {
    return plan.shapeProblem ? plan.shapeProblem
      : plan.centerSlot ? 'a Center line slot: set the Cut Bit that cut it'
      : plan.noHole ? 'no Hole Diameter'
      : plan.noKeyhole ? 'no Keyhole Bit, or a Neck as wide as it'
      : plan.tooWide ? (plan.plunge ? 'hole and chamfer wider than the V-bit reaches, to plunge' : 'chamfer wider than the V-bit reaches')
      : plan.tooDeep ? (plan.plunge ? 'the plunge goes deeper than the cut' : 'chamfer deeper than the cut')
      : plan.noRoom ? 'no Cut Bit for the slot around the part' : null;
  }
  // The header, a refusal or the note about the slot, and the startup;
  // null when it was refused (`lines` then holds the whole program).
  function chamferProgramStart(params, plan, shapeLabel, extras) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var f = function(v) { return v.toFixed(isImperial ? 4 : 3); };
    var lines = programHeader(params, { shapeLabel: shapeLabel, extraComments: extras });
    // A pen, drag knife or laser can't cut a bevel: that takes a V-bit's
    // spinning flank.
    var entry = straightEntry(params);
    var problem = entry ? 'a chamfer needs a spinning V-bit, not a ' + entry : chamferRefusal(plan);
    if (problem) {
      lines.push('(WARNING: ' + problem + '; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return { lines: lines, refused: true };
    }
    if (plan.pastRoom > 0) {
      lines.push(comment('Note: the V-bit\'s other side also cuts ' + f(plan.pastRoom) + unitsLabel + ' past the cut'));
    }
    lines.push.apply(lines, startupBlock(params));
    return { lines: lines, refused: false };
  }

  function generateCircleChamferProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var plan = circleChamferPlan(params);
    var placed = resolveShapeOrigin(params, positions, circleShapeBbox(params), circleCorners(params));
    var extras = chamferComments(params, plan, 'the ' + params.diameter + unitsLabel + ' circle', placed.label);
    if (plan.plunge) extras.push('Plunged at its center, like a countersink');
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    var start = chamferProgramStart(params, plan, 'Circle chamfer' + (positions.length > 1 ? ' × ' + positions.length : ''), extras);
    var lines = start.lines;
    if (start.refused) return lines.join('\n');

    var shift = placed.shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + ')');
      }
      emitOneCircleChamfer(lines, params, plan, mx, my);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function generateRectangleChamferProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = withShapeTurn(computePatternPositions(params.pattern), params.startAngleDeg);
    var plan = rectangleChamferPlan(params);
    var placed = resolveShapeOrigin(params, positions, rectangleShapeBbox(params), rectangleCorners(params));
    var extras = chamferComments(params, plan, 'the ' + params.width + unitsLabel + ' x ' + params.height + unitsLabel + ' rectangle', placed.label);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    var start = chamferProgramStart(params, plan, 'Rectangle chamfer' + (positions.length > 1 ? ' × ' + positions.length : ''), extras);
    var lines = start.lines;
    if (start.refused) return lines.join('\n');

    var shift = placed.shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      // The rectangle's own path with the tip's inset for the bit radius.
      var geom = computeRectangleGeom(Object.assign({}, chamferCorners(params), { bitDiameter: 2 * plan.inset }), mx, my, pos.rotDeg);
      emitChamferPasses(lines, params, plan, rectangleSegments(geom), { x: mx, y: my });
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function generateDrillChamferProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var hole = drillChamferParams(params);
    var plan = drillChamferPlan(params);
    // Where the holes were drilled: placed with the drill's own size.
    var origin = resolveDrillOrigin(params.origin, params.pattern, positions, params.chamfer.holeDiameter || 0, params.inset);
    var extras = chamferComments(hole, plan, 'the ' + params.chamfer.holeDiameter + unitsLabel + ' hole' + (positions.length > 1 ? 's' : ''), origin.label);
    if (plan.plunge) extras.push('Plunged at each hole\'s center, like a countersink');
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    var start = chamferProgramStart(params, plan, 'Drill chamfer' + (positions.length > 1 ? ' × ' + positions.length : ''), extras);
    var lines = start.lines;
    if (start.refused) return lines.join('\n');

    var shift = origin.shift;
    for (var p = 0; p < positions.length; p++) {
      var mx = positions[p].x + shift.x;
      var my = positions[p].y + shift.y;
      if (positions.length > 1) {
        lines.push('(Hole ' + (p + 1) + '/' + positions.length +
                   ' at X' + fixed(mx, 3) + ' Y' + fixed(my, 3) + ')');
      }
      emitOneCircleChamfer(lines, hole, plan, mx, my);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // A chamfer program: one copy per pattern position, each along the path
  // `pathAt(x, y, pos)` gives ({ segs, center }: the shape's path at the
  // tip's inset, and its middle for a path shrunk to a point).
  function chamferShapeProgram(params, plan, label, what, positions, placed, pathAt) {
    var extras = chamferComments(params, plan, what, placed.label);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    var start = chamferProgramStart(params, plan, label + ' chamfer' + (positions.length > 1 ? ' × ' + positions.length : ''), extras);
    var lines = start.lines;
    if (start.refused) return lines.join('\n');
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + placed.shift.x;
      var my = pos.y + placed.shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      var path = pathAt(mx, my, pos);
      emitChamferPasses(lines, params, plan, path.segs, path.center);
    }
    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function generatePolygonChamferProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var plan = polygonChamferPlan(params);
    var inset = Object.assign({}, chamferCorners(params), { bitDiameter: 2 * plan.inset });
    var placed = resolveShapeOrigin(params, positions, polygonShapeBbox(params), polygonCorners(params));
    var sides = computePolygonGeom(params).sides;
    return chamferShapeProgram(params, plan, 'Polygon', 'the ' + sides + '-sided polygon', positions, placed, function(x, y, pos) {
      return { segs: polygonSegments(computePolygonGeom(inset, x, y, pos.rotDeg)), center: { x: x, y: y } };
    });
  }

  function generateStarChamferProgram(params) {
    var positions = computePatternPositions(params.pattern);
    var plan = starChamferPlan(params);
    var outer = (params.cutType || 'inner') === 'outer';
    // Its points (inside) and the corners between them (outside) are sharp
    // corners the cut bit left round.
    var base = plan.shapeProblem ? null : roundCutCorners(starOutline(params, outer ? plan.inset : -plan.inset), chamferCutBit(params) / 2 - plan.inset, outer);
    var placed = resolveShapeOrigin(params, positions, polygonShapeBbox(params), polygonCorners(params));
    var n = Math.max(3, Math.min(12, Math.floor(params.sides || 5)));
    return chamferShapeProgram(params, plan, 'Star', 'the ' + n + '-pointed star', positions, placed, function(x, y, pos) {
      return { segs: base ? placeSegs(base, x, y, pos.rotDeg) : [], center: { x: x, y: y } };
    });
  }

  function generateTrapezoidChamferProgram(params) {
    var name = params.triangle ? 'Triangle' : params.kind === 'ellipse' ? 'Ellipse' : params.kind === 'arch' ? 'Arch' : 'Trapezoid';
    var positions = withShapeTurn(computePatternPositions(params.pattern), params.startAngleDeg);
    var plan = trapezoidChamferPlan(params);
    var baseGeom = plan.shapeProblem ? null : computeTrapezoidGeom(Object.assign({}, chamferCorners(params), { bitDiameter: 2 * plan.inset }));
    // What Corner Radius doesn't round (an arch's top) is rounded here.
    if (baseGeom && baseGeom.segs) baseGeom = Object.assign({}, baseGeom, { segs: roundCutCorners(baseGeom.segs, chamferCutBit(params) / 2 - plan.inset, (params.cutType || 'inner') === 'outer') });
    var placed = resolveShapeOrigin(params, positions, trapezoidShapeBbox(params), trapezoidCorners(params));
    return chamferShapeProgram(params, plan, name, 'the ' + name.toLowerCase(), positions, placed, function(x, y, pos) {
      return { segs: placeConvexGeom(baseGeom, x, y, pos.rotDeg).segs || [], center: { x: x, y: y } };
    });
  }

  function generateSlotChamferProgram(params) {
    var plan = slotChamferPlan(params);
    params = slotChamferParams(params);
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var half = slotHalfWidth(params), width = half * 2;
    var cl = slotCenterline(params);
    var isArc = (params.slotType || 'straight') === 'arc';
    var isGrid = !isArc && !!(params.pattern && params.pattern.enabled && params.pattern.style === 'grid');
    var lineParams = function(pos) {
      return Object.assign({}, params, { slotType: 'straight', length: (pos.span || 0) + width, angleDeg: 0 });
    };
    var clFor = function(pos) { return isGrid ? slotCenterline(lineParams(pos)) : cl; };
    var problem = plan.centerSlot ? null : isGrid ? slotProblem(lineParams(positions[0]), clFor(positions[0]), half) : slotProblem(params, cl, half);
    if (problem && !plan.shapeProblem) plan.shapeProblem = problem;
    var placed = { label: '', shift: { x: 0, y: 0 } };
    if (!plan.shapeProblem && !plan.centerSlot) {
      var op = !isGrid ? slotOriginParts(params, cl) : {
        bbox: function(pos) { return slotOriginParts(lineParams(pos), clFor(pos)).bbox(pos); },
        corners: slotOriginParts(lineParams(positions[0]), clFor(positions[0])).corners
      };
      placed = resolveShapeOrigin(params, positions, op.bbox, op.corners);
    }
    var d = (params.cutType || 'inner') === 'outer' ? half + plan.inset : half - plan.inset;
    return chamferShapeProgram(params, plan, 'Slot', 'the ' + width + unitsLabel + ' slot', positions, placed, function(x, y, pos) {
      var pc = placeSlot(clFor(pos), x, y, pos.rotDeg);
      if (d > 1e-6) return { segs: slotOutline(pc, d) };
      // Shrunk to its centre line: along it and back.
      var there = pc.type === 'line' ? { type: 'line', x0: pc.x0, y0: pc.y0, x1: pc.x1, y1: pc.y1, len: Math.hypot(pc.x1 - pc.x0, pc.y1 - pc.y0) }
        : arcSeg(pc.cx, pc.cy, pc.r, pc.a0, pc.a1);
      return { segs: [there, reverseSeg(there)] };
    });
  }

  // Each keyhole the keyhole program made, placed the same way (with the
  // keyhole bit's head, not the V-bit), chamfered round its opening.
  function generateKeyholeChamferProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var c = params.chamfer, positions = computePatternPositions(params.pattern);
    var plan = keyholeChamferPlan(params);
    var startDeg = params.startAngleDeg || 0, len = params.slotLength || 0;
    var placed = (params.origin || 'hole') === 'hole' ? { label: 'plunge hole center', shift: { x: 0, y: 0 } }
      : resolveKeyholeOrigin(Object.assign({}, params, { bitDiameter: c.keyholeBit || 0 }), positions);
    var r = (c.keyholeBit || 0) / 2 - plan.inset, w = (c.keyholeNeck || 0) / 2 - plan.inset;
    return chamferShapeProgram(Object.assign({}, params, { cutType: 'inner' }), plan, 'Keyhole', 'the ' + (c.keyholeBit || 0) + unitsLabel + ' keyhole',
      positions, placed, function(x, y, pos) {
        return { segs: keyholeOpening(x, y, startDeg + (pos.rotDeg || 0), len, r, w), center: { x: x, y: y } };
      });
  }

  // A chamfer along any shape's path: passes about a Depth of Cut apart
  // overall, each removing about as much as the last (the chamfer grows
  // with the square of its depth), ramped in along the path, then a lap.
  // A path shrunk to a
  // point (a square pocket the tip reaches the middle of) is a plunge
  // there, like a countersink.
  function emitChamferPasses(lines, params, plan, segs, center) {
    segs = lapWay(segs, cutsClockwise(params));
    var first = segs[0];
    var x0 = !first ? center.x : first.type === 'line' ? first.x0 : first.cx + first.r * Math.cos(first.a0);
    var y0 = !first ? center.y : first.type === 'line' ? first.y0 : first.cy + first.r * Math.sin(first.a0);
    lines.push('G0 X' + x0.toFixed(xyDp) + ' Y' + y0.toFixed(xyDp));
    var safeHeight = safeHopDelta.toFixed(3);
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + (isImperial ? (2 * 0.0393701) : 2).toFixed(3));
    var passes = Math.max(1, Math.ceil(plan.height / (params.chamfer.depthOfCut || params.depthOfCut) - 1e-9));
    var prevZ = 0;
    for (var k = 1; k <= passes; k++) {
      var targetZ = -(plan.height * Math.sqrt(k / passes) + plan.tipOffset);
      if (!first) {
        lines.push('G1 Z' + targetZ.toFixed(3) + ' F' + params.plungeFeedRate);
        prevZ = targetZ;
        continue;
      }
      rampIn(lines, segs, prevZ, targetZ, Infinity, params.feedRate, params.plungeFeedRate);
      emitSegmentLap(lines, segs, params.feedRate);
      prevZ = targetZ;
    }
    lines.push('G0 Z' + safeHeight);
  }

  // Each pass widens the chamfer by about a Depth of Cut, the tip on the
  // same circle and deeper: a helix down (as many turns as keep it to
  // rampSlope), then a lap at depth.
  // A hole too small for a circle is a countersink at its center.
  function emitOneCircleChamfer(lines, params, plan, cx, cy) {
    var r = plan.pathRadius;
    var cw = cutsClockwise(params);
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;
    var lap = 2 * Math.PI * r;
    var passes = Math.max(1, Math.ceil(plan.height / (params.chamfer.depthOfCut || params.depthOfCut) - 1e-9));

    lines.push('G0 X' + (cx + r).toFixed(xyDp) + ' Y' + cy.toFixed(xyDp));
    var safeHeight = safeHopDelta.toFixed(3);
    lines.push('G0 Z' + safeHeight);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    lines.push('G0 Z' + slowPlungeStart);

    var prevZ = parseFloat(slowPlungeStart);
    for (var k = 1; k <= passes; k++) {
      var targetZ = -(plan.height * Math.sqrt(k / passes) + plan.tipOffset);
      if (lap < minRamp || straightIn) {
        lines.push('G1 Z' + targetZ.toFixed(3) + ' F' + plungeFeedRate);
        prevZ = targetZ;
        continue;
      }
      var turns = Math.min(64, Math.max(1, Math.ceil((prevZ - targetZ) / (lap * rampSlope) - 1e-9)));
      var helixFeed = ' F' + slopeFeed((prevZ - targetZ) / turns / lap, feedRate, plungeFeedRate);
      for (var h = 1; h <= turns; h++) {
        lines.push(arcWord(cw) + ' X' + (cx - r).toFixed(5) + ' Y' + cy.toFixed(5) +
                   ' I' + (-r).toFixed(5) + ' J0' +
                   ' Z' + (prevZ + (targetZ - prevZ) * (h - 0.5) / turns).toFixed(3) + helixFeed);
        lines.push(arcWord(cw) + ' X' + (cx + r).toFixed(5) + ' Y' + cy.toFixed(5) +
                   ' I' + r.toFixed(5) + ' J0' +
                   ' Z' + (prevZ + (targetZ - prevZ) * h / turns).toFixed(3) + helixFeed);
      }
      lines.push(arcWord(cw) + ' X' + (cx - r).toFixed(5) + ' Y' + cy.toFixed(5) +
                 ' I' + (-r).toFixed(5) + ' J0 F' + feedRate);
      lines.push(arcWord(cw) + ' X' + (cx + r).toFixed(5) + ' Y' + cy.toFixed(5) +
                 ' I' + r.toFixed(5) + ' J0');
      prevZ = targetZ;
    }

    lines.push('G0 Z' + safeHeight);
  }

  // Circle pocket clearing: same idea as rectangle clearing — helical
  // bore at pocket center, then expand outward through concentric
  // circles with G1 cutting transitions between them.
  function generateCircleClearingProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var baseGeom = computeCircleGeom(params);
    var stepoverPct = params.stepoverPct || 40;
    var step = params.bitDiameter * (stepoverPct / 100);

    var placed = resolveShapeOrigin(params, positions, circleShapeBbox(params), circleCorners(params));
    var extras = [
      'Diameter: ' + params.diameter + unitsLabel,
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Stepover: ' + stepoverPct + '% (' + step.toFixed(3) + unitsLabel + ')',
      straightEntry(params) ? null : 'Entry: helical bore then expanding outward',
      'Origin: ' + placed.label
    ].filter(Boolean);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));

    var lines = programHeader(params, {
      shapeLabel: 'Circle (clearing)' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (baseGeom.pathRadius <= NOTHING_EPS) {
      lines.push('(WARNING: circle smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    if (step <= 0) {
      lines.push('(WARNING: stepover produced non-positive distance; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var shift = placed.shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + ')');
      }
      emitOneCircleClearing(lines, params, mx, my, step);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOneCircleClearing(lines, params, offsetX, offsetY, step) {
    var geom = computeCircleGeom(params, offsetX, offsetY);
    var cw = cutsClockwise(params);
    var cx = geom.cx, cy = geom.cy;
    var pathRadius = geom.pathRadius;
    var toolRadius = geom.toolRadius;
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;

    // Build concentric radii outer→inner, then reverse.
    var radii = [];
    var offset = 0;
    while (true) {
      var r = pathRadius - offset;
      if (r <= 0) break;
      radii.push(r);
      if (r <= toolRadius) break;
      offset += step;
    }
    radii.reverse();

    var helixRadius = toolRadius * 0.6;
    helixRadius = Math.min(helixRadius, pathRadius - (isImperial ? 0.00004 : 0.001));
    var useHelix = !straightIn && 2 * Math.PI * helixRadius >= minRamp;
    if (!useHelix) helixRadius = 0;
    var helixStartX = cx + helixRadius;

    lines.push('G0 X' + helixStartX.toFixed(xyDp) + ' Y' + cy.toFixed(xyDp));
    var safeHeight = safeHopDelta.toFixed(3);
    lines.push('G0 Z' + safeHeight);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    lines.push('G0 Z' + slowPlungeStart);

    var prevZ = parseFloat(slowPlungeStart);
    var currentDepth = 0;
    var maxPitchPerTurn = toolRadius * 0.5;

    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      var targetZ = -nextDepth;
      var descent = prevZ - targetZ;

      if (useHelix) {
        var numTurns = Math.max(1, Math.ceil(descent / maxPitchPerTurn));
        var pitchPerTurn = descent / numTurns;
        var helixLeftX = cx - helixRadius;
        var helixRightX = cx + helixRadius;
        for (var t = 0; t < numTurns; t++) {
          var midZ = prevZ - pitchPerTurn * t - pitchPerTurn / 2;
          var endZ = prevZ - pitchPerTurn * (t + 1);
          lines.push(arcWord(cw) + ' X' + helixLeftX.toFixed(5) + ' Y' + cy.toFixed(5) +
                     ' I' + (-helixRadius).toFixed(5) + ' J0' +
                     ' Z' + midZ.toFixed(3) + ' F' + plungeFeedRate);
          lines.push(arcWord(cw) + ' X' + helixRightX.toFixed(5) + ' Y' + cy.toFixed(5) +
                     ' I' + helixRadius.toFixed(5) + ' J0' +
                     ' Z' + endZ.toFixed(3) + ' F' + plungeFeedRate);
        }
      } else {
        lines.push('G1 Z' + targetZ.toFixed(3) + ' F' + plungeFeedRate);
      }

      if (radii.length > 0) {
        // G1 from helix end (rightmost) outward to innermost circle
        // start (rightmost of that ring), then walk outward. Each
        // between-ring G1 is a short radial cut through fresh material.
        lines.push('G1 X' + (cx + radii[0]).toFixed(xyDp) + ' Y' + cy.toFixed(xyDp) +
                   ' F' + plungeFeedRate);
        for (var i = 0; i < radii.length; i++) {
          var rr = radii[i];
          // Full circle at Z = targetZ, as two semicircles.
          lines.push(arcWord(cw) + ' X' + (cx - rr).toFixed(5) + ' Y' + cy.toFixed(5) +
                     ' I' + (-rr).toFixed(5) + ' J0 F' + feedRate);
          lines.push(arcWord(cw) + ' X' + (cx + rr).toFixed(5) + ' Y' + cy.toFixed(5) +
                     ' I' + rr.toFixed(5) + ' J0');
          if (i < radii.length - 1) {
            lines.push('G1 X' + (cx + radii[i + 1]).toFixed(xyDp) + ' Y' + cy.toFixed(xyDp) +
                       ' F' + plungeFeedRate);
          }
        }
      }

      prevZ = targetZ;
      currentDepth = nextDepth;

      if (currentDepth < depth - 1e-6) {
        // A pen or knife would drag across the floor: lift first.
        if (straightIn) lines.push('G0 Z' + safeHeight);
        lines.push('G0 X' + helixStartX.toFixed(xyDp) + ' Y' + cy.toFixed(xyDp));
      }
    }

    lines.push('G0 Z' + safeHeight);
  }

  // === PLANER =============================================================
  //
  // Surface a flat rectangular region with a raster pattern. Ported (with
  // simplifications) from ToolBench Planer — same core zigzag / spiral
  // math, minus thickness-mode and wasteboard-mode which stay TODOs.
  //
  // Overrun extends the cut area past every edge so the tool overshoots
  // slightly and doesn't leave scallops at the boundaries: each pass starts
  // and ends with the bit's edge Overrun clear of the stock, and the first
  // and last passes across hang over by Overrun or (100 - Stepover)% of
  // the bit, whichever is more.
  //
  // Origin controls which corner of the pre-overrun region lands at
  // work coord (0, 0) — same semantics as Rectangle's origin, so users
  // don't have to relearn the convention.
  //
  // Patterns:
  //   zigzagY — long strokes along Y, stepover advances along X
  //   zigzagX — long strokes along X, stepover advances along Y
  //   spiral  — outside-in rectangular spiral
  function generatePlanerProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var mode = params.mode || 'depth';
    var isThickness = (mode === 'thickness');
    var isWasteboard = (mode === 'wasteboard');
    var startingThickness = params.startingThickness || 0;
    var width = params.width, height = params.height;
    // Wasteboard mode = full machine travel; overrun disabled since
    // the tool can't go past the machine bounds.
    var overrun = isWasteboard ? 0 : (params.overrun || 0);
    var depth = params.depth, depthOfCut = params.depthOfCut;
    var bitDiameter = params.bitDiameter;
    var stepoverPct = params.stepoverPct || 40;
    var feedRate = params.feedRate, plungeFeedRate = params.plungeFeedRate;
    var pattern = params.pattern || 'zigzagY';
    // Zigzag passes alternate (Both Ways); Conventional / Climb cut every
    // pass the same way, lifting to go back between them. Spiral ignores it.
    var cutDirection = pattern === 'spiral' ? 'both' : (params.cutDirection || 'both');
    // Spiral from the outside in (default) or the inside out.
    var fromInside = pattern === 'spiral' && params.spiralFrom === 'inside';

    // Wasteboard: G54 X0 Y0 is set at the front-left corner of the
    // machine's travel, and the program runs 0…$130 × 0…$131 from it.
    // That corner is machine travelMin (0,0 when homing sets the origin
    // there, -$130/-$131 on machines whose coordinates run negative); the
    // keepout zones, kept in machine coordinates, are moved by it.
    var travelMin = isWasteboard && params.travelMin ? { x: params.travelMin.x, y: params.travelMin.y } : { x: 0, y: 0 };
    // Where X0 Y0 really is, in machine coordinates (ncSender's work
    // offset, read once homed). Given, the program cuts the travel and
    // leaves the zones out from there, wherever X0 Y0 was set (homing's
    // pull-off often leaves it a few mm in). Without it, X0 Y0 must be
    // the travel's front-left corner.
    var workOrigin = isWasteboard && params.workOrigin ? { x: params.workOrigin.x, y: params.workOrigin.y } : null;
    var wo = workOrigin || travelMin;
    // Zones are kept this far beyond the bit's edge as well.
    var keepoutGap = isImperial ? 0.125 : 3;
    // Wasteboard zero is always the travel's front-left corner.
    var origin = isWasteboard ? 'front-left' : (params.origin || 'front-left');
    var bl = regionBottomLeft(origin, width, height);
    // Overrun is from the bit's edge, so each pass plunges and leaves clear
    // of the stock (Wasteboard has none: its inset is below).
    var clear = isWasteboard ? 0 : overrun + (bitDiameter || 0) / 2;
    var stepoverDist = bitDiameter * (stepoverPct / 100);
    // Across the passes the first and last hang over the stock's edge by
    // Overrun or by (100 - Stepover)% of the bit, whichever is more, so
    // they take a stepover like the others instead of running in the air
    // beside the stock. A spiral's laps turn at corners inside the stock,
    // so its bit hangs over at least 0.29 of its radius: enough to reach
    // the stock's corners.
    // At least a hair over, so rounding never leaves the edge a sliver short.
    var hang = Math.max(overrun, (bitDiameter || 0) - stepoverDist,
      pattern === 'spiral' ? (bitDiameter || 0) / 2 * (1 - Math.SQRT1_2) + 1e-6 : 0, isImperial ? 0.002 : 0.05);
    var across = isWasteboard ? 0 : hang - (bitDiameter || 0) / 2;
    // Stock narrower across than the bit's reach: one pass down its middle
    // (a spiral runs it along the longer side, straight).
    var crossLen = pattern === 'zigzagX' ? height : pattern === 'zigzagY' ? width : Math.min(width, height);
    var narrow = !isWasteboard && crossLen + 2 * across <= 0;
    if (narrow && pattern === 'spiral') {
      pattern = width >= height ? 'zigzagX' : 'zigzagY';
      fromInside = false;
    }
    var clearX = pattern === 'zigzagX' ? clear : across;
    var clearY = pattern === 'zigzagY' ? clear : across;
    var startX = bl.x - clearX;
    var startY = bl.y - clearY;
    var cutW = width + clearX * 2;
    var cutH = height + clearY * 2;
    // Stock narrower than the bit: a single pass down its middle.
    var minCross = pattern === 'spiral' ? 0.001 : 0;
    if (!isWasteboard && cutW < minCross) { startX = bl.x + width / 2 - minCross / 2; cutW = minCross; }
    if (!isWasteboard && cutH < minCross) { startY = bl.y + height / 2 - minCross / 2; cutH = minCross; }
    // Wasteboard: pull the whole cut area IN by bit radius so the tool's
    // OUTER EDGE stops at the machine travel bounds. Without this inset
    // the tool center travels all the way to $130/$131 and the cutter
    // over-travels by bit radius, crashing into the machine frame.
    // pastTravel: the bit's center goes to the travel's edge instead, so its
    // edge surfaces a bit radius past it, all of the bed it can reach (a
    // hair in, so rounding never asks for a move past a soft limit).
    var pastTravel = isWasteboard && !!params.pastTravel;
    if (isWasteboard) {
      var inset = pastTravel ? (isImperial ? 0.002 : 0.01) : bitDiameter / 2;
      startX += inset + travelMin.x - wo.x;
      startY += inset + travelMin.y - wo.y;
      cutW  -= inset * 2;
      cutH  -= inset * 2;
    }
    // The first pass of each lap cuts the bit's full width, not a stepover's,
    // so it runs at 70% of the feed (still a full chip, unlike a slower one):
    // on Wasteboard (nothing past the travel to hang over) and a spiral from
    // the inside out. On stock the first pass hangs over the edge and takes
    // a stepover at most.
    // Rounded turnarounds pull the pass ends in by their radius, and so
    // the reach toward the edge where a turn isn't: no matter past the
    // stock's overrun, but at the travel's edge on Wasteboard, so 2 mm there.
    var maxTurn = isWasteboard ? (isImperial ? 0.08 : 2) : Infinity;
    // A spiral's laps turn square corners: farther apart than 0.85 of the
    // bit, a speck is left at each turn between two laps.
    var lapStep = pattern === 'spiral' ? Math.min(stepoverDist, bitDiameter * 0.85) : stepoverDist;
    var firstFeed = stepoverPct < 70 && (isWasteboard || fromInside) ? Math.round(feedRate * 0.7 * 10) / 10 : feedRate;
    // Wasteboard: leave out ncSender Pro's keepout zone (machine
    // coordinates, like this mode's), widened by the bit radius so the
    // cutter's edge stays out of it. What's left is up to four
    // rectangles, each surfaced in turn on every pass.
    // Each zone (ncSender's, the ATCi's) is taken out of what's left of
    // the last; keepoutsHit are those that removed something.
    var keepouts = isWasteboard && params.keepouts ? params.keepouts.map(function(k) {
      var dx = bl.x - wo.x, dy = bl.y - wo.y;
      return { name: k.name, minX: k.minX + dx, maxX: k.maxX + dx, minY: k.minY + dy, maxY: k.maxY + dy, m: k };
    }) : [];
    var areas = [{ x: startX, y: startY, w: cutW, h: cutH }];
    var keepoutsHit = [];
    keepouts.forEach(function(k) {
      var next = [];
      areas.forEach(function(a) { next = next.concat(subtractKeepout(a, k, bitDiameter / 2 + keepoutGap)); });
      if (next.length !== areas.length || next.some(function(a, i) { return a !== areas[i]; })) keepoutsHit.push(k);
      areas = next;
    });

    // Both ways along X or Y around zones at an edge or corner: one
    // continuous zigzag (planerRows) instead of separate areas.
    var rowPlan = keepoutsHit.length && cutDirection === 'both' && pattern !== 'spiral'
      ? planerRows(pattern === 'zigzagX', { x: startX, y: startY, w: cutW, h: cutH }, keepouts, bitDiameter / 2 + keepoutGap, stepoverDist) : null;

    var modeLabels = { depth: 'Target Depth', thickness: 'Target Thickness', wasteboard: 'Wasteboard Surfacing' };
    var extras = [
      'Mode: ' + (modeLabels[mode] || mode),
      'Region: ' + width + ' x ' + height + ' ' + unitsLabel
    ];
    if (isWasteboard) {
      if (workOrigin) {
        extras.push('Made for X0 Y0 at machine X ' + +wo.x.toFixed(4) + ', Y ' + +wo.y.toFixed(4) + unitsLabel + ': keep it there');
        extras.push('Cuts the travel from machine X ' + travelMin.x + ', Y ' + travelMin.y + '; Z0 on the wasteboard surface');
      } else {
        extras.push('Set G54 X0/Y0 at the front-left corner of the machine travel (machine X ' + travelMin.x + ', Y ' + travelMin.y + '); Z0 on the wasteboard surface');
      }
      if (pastTravel) extras.push('Bit center to the travel\'s edge: its edge cuts up to ' + +(bitDiameter / 2).toFixed(4) + unitsLabel + ' past it');
    }
    if (!isWasteboard) extras.push('Overrun: ' + overrun + unitsLabel + ' (cut area ' + +cutW.toFixed(4) + ' x ' + +cutH.toFixed(4) + ')');
    if (narrow) extras.push('One pass down the middle: the stock is narrower than the bit');
    else if (!isWasteboard) extras.push('First and last pass: the bit hangs ' + +hang.toFixed(isImperial ? 4 : 3) + unitsLabel + ' past the stock');
    if (isThickness) {
      extras.push('Starting Thickness: ' + +(+startingThickness).toFixed(isImperial ? 4 : 3) + unitsLabel +
                  ', Target Thickness: ' + +(startingThickness - depth).toFixed(isImperial ? 4 : 3) + unitsLabel);
      extras.push('Amount to Remove: ' + depth + unitsLabel + ', Step: ' + depthOfCut + unitsLabel);
    } else {
      extras.push('Depth: ' + depth + unitsLabel + ', Step: ' + depthOfCut + unitsLabel);
    }
    extras.push('Stepover: ' + stepoverPct + '% (' + stepoverDist.toFixed(3) + unitsLabel + ')');
    extras.push('Pattern: ' + pattern);
    if (lapStep < stepoverDist - 1e-9) extras.push('Spiral laps at most 85% of the bit apart, to cut their corners');
    if (firstFeed !== feedRate) extras.push('First pass at 70% feed [' + firstFeed + unitsLabel + '/min]: it cuts the full bit width');
    if (cutDirection !== 'both') extras.push('Cut direction: ' + cutDirection + ' (every pass the same way)');
    if (fromInside) extras.push('Spiral: from the inside out');
    keepoutsHit.forEach(function(k) {
      var mk = k.m || k;
      extras.push('Keepout zone left out: ' + (k.name || 'ncSender'));
      extras.push('  machine X ' + mk.minX + '-' + mk.maxX + ', Y ' + mk.minY + '-' + mk.maxY + unitsLabel);
      extras.push('  kept clear by the bit radius plus ' + keepoutGap + unitsLabel);
    });
    if (keepoutsHit.length) extras.push(rowPlan ? 'Surfacing around the keepout in one continuous zigzag' : 'Surfacing ' + areas.length + ' area' + (areas.length === 1 ? '' : 's') + ' around the keepout');
    // A zone that's on but outside the surfacing area, e.g. on a machine
    // whose coordinates run negative, removes nothing; say so rather than
    // let it look avoided.
    keepouts.forEach(function(k) {
      if (keepoutsHit.indexOf(k) >= 0) return;
      var mo = k.m || k;
      extras.push('Keepout zone outside the surfacing area, not avoided: ' + (k.name || 'ncSender'));
      extras.push('  machine X ' + mo.minX + '-' + mo.maxX + ', Y ' + mo.minY + '-' + mo.maxY + unitsLabel);
    });
    extras.push('Origin: ' + origin);

    var lines = programHeader(params, {
      shapeLabel: 'Planer' + (isThickness ? ' (thickness)' : isWasteboard ? ' (wasteboard)' : ''),
      z0: isThickness ? 'the wasteboard, under the stock' : isWasteboard ? 'the wasteboard surface' : null,
      extraComments: extras
    });

    // On stock a single pass (no width across) is fine: narrower than the bit.
    var noArea = isWasteboard ? cutW <= 0 || cutH <= 0 : cutW < 0 || cutH < 0 || (cutW <= 0 && cutH <= 0);
    if (bitDiameter <= 0 || stepoverDist <= 0 || noArea || !areas.length) {
      lines.push('(WARNING: invalid parameters; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    if (isThickness && depth >= startingThickness - 1e-9) {
      lines.push('(WARNING: Amount to Remove is the whole Starting Thickness or more, so the bit would cut into the wasteboard; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    // Safe hop above the tallest surface the tool could hit:
    //   - thickness mode: above the current top of stock (thicknessStartZ)
    //   - depth/wasteboard: above workpiece Z0 (workpiece top)
    var safeHopWork = (isThickness ? (startingThickness + safeHopDelta) : safeHopDelta).toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);

    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      // Thickness mode: positive Z above wasteboard, decreasing per pass.
      // Depth/wasteboard: negative Z below workpiece Z0.
      var z = isThickness ? (startingThickness - nextDepth) : -nextDepth;
      lines.push('(Pass Z' + z.toFixed(3) + ')');
      if (rowPlan) {
        var r0 = rowPlan[0], s0 = pattern === 'zigzagX' ? { x: r0.lo, y: r0.b } : { x: r0.b, y: r0.lo };
        // Back to the start of the next depth: lift clear of the zones first.
        if (currentDepth > 0) lines.push(machineSafeZLine(params));
        lines.push('G0 X' + s0.x.toFixed(xyDp) + ' Y' + s0.y.toFixed(xyDp));
        lines.push('G0 Z' + safeHopWork);
        var rowApproach = isThickness ? (startingThickness - currentDepth + 0.5).toFixed(3) : (parseFloat(slowPlungeStart) - currentDepth).toFixed(3);
        lines.push('G0 Z' + rowApproach);
        lines.push('G1 Z' + z.toFixed(3) + ' F' + plungeFeedRate);
        emitPlanerRows(lines, pattern === 'zigzagX', rowPlan, stepoverDist, feedRate, firstFeed, maxTurn);
        lines.push('G0 Z' + safeHopWork);
        currentDepth = nextDepth;
        continue;
      }
      for (var ai = 0; ai < areas.length; ai++) {
        var a = areas[ai];
        // Around a keepout, the move to the next area would cross the zone
        // at the surface hop height, low enough to hit a tool rack there,
        // so lift to machine safe Z first (the startup block already did
        // for the first area).
        if (keepoutsHit.length && (ai > 0 || currentDepth > 0)) lines.push(machineSafeZLine(params));
        // A spiral on stock turns inside its edges: from the outside in it
        // plunges clear of the stock, Overrun before it, and feeds in along
        // its first side; from the inside out it leaves the same way.
        var leadX = !isWasteboard && pattern === 'spiral' ? Math.min(a.x, bl.x - clear) : a.x;
        var plungeX = fromInside ? a.x : leadX;
        lines.push('G0 X' + plungeX.toFixed(xyDp) + ' Y' + a.y.toFixed(xyDp));
        lines.push('G0 Z' + safeHopWork);
        // In thickness mode approach plunge from just above the previous
        // surface (or slowPlungeStart above workpiece top, whichever is
        // lower). Simpler: just G0 to a safe-approach Z above the target.
        var approachZ = isThickness
          ? (startingThickness - currentDepth + 0.5).toFixed(3)
          : (parseFloat(slowPlungeStart) - currentDepth).toFixed(3);   // depth mode: just above the previous pass's floor
        // One way: the lap plunges at its first pass's start itself.
        if (cutDirection === 'both' && !fromInside) {
          lines.push('G0 Z' + approachZ);
          lines.push('G1 Z' + z.toFixed(3) + ' F' + plungeFeedRate);
        }
        if (fromInside) emitSpiralFromInside(lines, a.x, a.y, a.w, a.h, lapStep, feedRate, { approach: approachZ, z: z.toFixed(3), plunge: plungeFeedRate, leadX: leadX }, firstFeed);
        else emitPlanerLap(lines, pattern, a.x, a.y, a.w, a.h, lapStep, feedRate,
          cutDirection === 'both' ? null : { climb: cutDirection === 'climb', hop: safeHopWork, approach: approachZ, z: z.toFixed(3), plunge: plungeFeedRate }, firstFeed, maxTurn);
        lines.push('G0 Z' + safeHopWork);
      }
      currentDepth = nextDepth;
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // The surfacing area (tool-centre box) minus a keepout box widened by
  // r: what's in front of and behind the zone runs the full width, what's
  // beside it only the zone's depth. A zone clear of the area changes
  // nothing.
  function subtractKeepout(a, k, r) {
    var x0 = a.x, y0 = a.y, x1 = a.x + a.w, y1 = a.y + a.h;
    var kx0 = k.minX - r, ky0 = k.minY - r, kx1 = k.maxX + r, ky1 = k.maxY + r;
    if (kx0 >= x1 || kx1 <= x0 || ky0 >= y1 || ky1 <= y0) return [a];
    var out = [];
    function add(ax0, ay0, ax1, ay1) {
      if (ax1 - ax0 > 1e-6 && ay1 - ay0 > 1e-6) out.push({ x: ax0, y: ay0, w: ax1 - ax0, h: ay1 - ay0 });
    }
    var my0 = Math.max(y0, ky0), my1 = Math.min(y1, ky1);
    add(x0, y0, x1, my0);
    add(x0, my0, Math.min(x1, kx0), my1);
    add(Math.max(x0, kx1), my0, x1, my1);
    add(x0, my1, x1, y1);
    return out;
  }

  function emitPlanerLap(lines, pattern, startX, startY, cutW, cutH, step, feedRate, oneWay, firstFeed, maxTurn) {
    if (firstFeed == null) firstFeed = feedRate;
    if (pattern === 'spiral') {
      emitSpiral(lines, startX, startY, cutW, cutH, step, feedRate, firstFeed);
      return;
    }
    var invert = (pattern === 'zigzagX');
    if (oneWay) { emitPlanerOneWay(lines, invert, startX, startY, cutW, cutH, step, feedRate, oneWay, firstFeed); return; }
    var stepDim = invert ? cutH : cutW;
    var numPasses = Math.ceil(stepDim / step) + 1;
    // Passes run along `a` (Y, or X when invert) and step across `b`. Each
    // turnaround's two corners are rounded with arcs of a quarter of the
    // stepover (half the step at most, on a short last one): at a square
    // corner the machine all but stops while the bit spins on the floor,
    // which burns; round, it keeps speed through the turn. The arcs stay
    // inside the old corners, so the bit reaches no farther.
    var aLo = invert ? startX : startY, aHi = invert ? startX + cutW : startY + cutH;
    var bLo = invert ? startY : startX, bHi = invert ? startY + cutH : startX + cutW;
    var pt = function(a, b) { return invert ? { x: a, y: b } : { x: b, y: a }; };
    var fmtXY = function(p) { return 'X' + p.x.toFixed(xyDp) + ' Y' + p.y.toFixed(xyDp); };
    var arc = function(from, to, c, ta, tb) {
      // Clockwise when the turn from heading ta to tb is to the right.
      var cross = ta.x * tb.y - ta.y * tb.x;
      lines.push((cross < 0 ? 'G2 ' : 'G3 ') + fmtXY(to) + ' I' + (c.x - from.x).toFixed(xyDp) + ' J' + (c.y - from.y).toFixed(xyDp) + ' F' + feedRate);
    };
    var dir = 1, b = bLo;
    for (var p = 0; p < numPasses; p++) {
      var aEnd = dir === 1 ? aHi : aLo;
      var nextB = p + 1 < numPasses ? Math.min(bLo + (p + 1) * step, bHi) : null;
      var gap = nextB == null ? 0 : nextB - b;
      var r = Math.min(step / 4, maxTurn || Infinity, gap / 2, (aHi - aLo) / 2);
      var f = p === 0 ? firstFeed : feedRate;
      if (nextB == null || gap <= 1e-9) {
        lines.push('G1 ' + (invert ? 'X' : 'Y') + aEnd.toFixed(invert ? xyDp : 3) + ' F' + f);
        if (nextB != null) b = nextB;
        dir *= -1;
        continue;
      }
      if (r < 0.01) {
        lines.push('G1 ' + (invert ? 'X' : 'Y') + aEnd.toFixed(invert ? xyDp : 3) + ' F' + f);
        lines.push('G1 ' + (invert ? 'Y' + nextB.toFixed(3) : 'X' + nextB.toFixed(xyDp)) + ' F' + feedRate);
      } else {
        var p1 = pt(aEnd - dir * r, b), p2 = pt(aEnd, b + r), p3 = pt(aEnd, nextB - r), p4 = pt(aEnd - dir * r, nextB);
        var along = pt(dir, 0), across = pt(0, 1), back = pt(-dir, 0);
        lines.push('G1 ' + fmtXY(p1) + ' F' + f);
        arc(p1, p2, pt(aEnd - dir * r, b + r), along, across);
        if (nextB - r - (b + r) > 1e-9) lines.push('G1 ' + fmtXY(p3) + ' F' + feedRate);
        arc(p3, p4, pt(aEnd - dir * r, nextB - r), across, back);
      }
      b = nextB;
      dir *= -1;
    }
  }

  // Around keepout zones at an edge or a corner of the bed, the zigzag can
  // run as one: each pass (row) just stops short of the zones, so the
  // L-shaped (or notched) area is surfaced without lifting, moving to
  // another area and plunging again, and with no seam between areas.
  // Rows are the usual stepover ones plus one on each edge of every zone's
  // band (zone + bit radius + gap, R), so the cut reaches right up to it.
  // null when a row would be split in two (a zone in the middle) or a step
  // between rows would cross a zone: then the areas are cut one by one.
  function planerRows(invert, rect, zones, R, step) {
    var aLo = invert ? rect.x : rect.y, aHi = invert ? rect.x + rect.w : rect.y + rect.h;
    var bLo = invert ? rect.y : rect.x, bHi = invert ? rect.y + rect.h : rect.x + rect.w;
    if (!(aHi > aLo) || !(bHi > bLo) || !(step > 0)) return null;
    var zs = zones.map(function(k) {
      return invert ? { a0: k.minX - R, a1: k.maxX + R, b0: k.minY - R, b1: k.maxY + R }
                    : { a0: k.minY - R, a1: k.maxY + R, b0: k.minX - R, b1: k.maxX + R };
    });
    var bs = [];
    for (var p = 0; p < 100000; p++) {
      var b = Math.min(bLo + p * step, bHi);
      bs.push(b);
      if (b >= bHi - 1e-9) break;
    }
    zs.forEach(function(z) { [z.b0, z.b1].forEach(function(v) { if (v > bLo + 1e-9 && v < bHi - 1e-9) bs.push(v); }); });
    bs.sort(function(u, v) { return u - v; });
    var uniq = [];
    bs.forEach(function(v) { if (!uniq.length || v - uniq[uniq.length - 1] > 1e-3) uniq.push(v); });
    var rows = [];
    for (var i = 0; i < uniq.length; i++) {
      var iv = [[aLo, aHi]];
      zs.forEach(function(z) {
        if (!(uniq[i] > z.b0 + 1e-9 && uniq[i] < z.b1 - 1e-9)) return;
        var out = [];
        iv.forEach(function(s) {
          if (z.a1 <= s[0] || z.a0 >= s[1]) { out.push(s); return; }
          if (z.a0 - s[0] > 1e-6) out.push([s[0], z.a0]);
          if (s[1] - z.a1 > 1e-6) out.push([z.a1, s[1]]);
        });
        iv = out;
      });
      if (iv.length !== 1) return null;
      rows.push({ b: uniq[i], lo: iv[0][0], hi: iv[0][1] });
    }
    // Each step to the next row, at the end the zigzag turns at, clear of
    // every zone.
    for (var k = 0; k + 1 < rows.length; k++) {
      var up = k % 2 === 0, s = up ? Math.min(rows[k].hi, rows[k + 1].hi) : Math.max(rows[k].lo, rows[k + 1].lo);
      for (var j = 0; j < zs.length; j++) {
        var z = zs[j];
        if (s > z.a0 + 1e-9 && s < z.a1 - 1e-9 && rows[k + 1].b > z.b0 + 1e-9 && rows[k].b < z.b1 - 1e-9) return null;
      }
    }
    return rows;
  }

  // The zigzag over planerRows' rows, both ways, turnarounds rounded as in
  // emitPlanerLap. Where the next row ends short of this one (a zone), the
  // bit runs back along this row to it before stepping over; where it ends
  // past it, the bit steps over and runs out to it first.
  function emitPlanerRows(lines, invert, rows, step, feedRate, firstFeed, maxTurn) {
    var pt = function(a, b) { return invert ? { x: a, y: b } : { x: b, y: a }; };
    var fmtXY = function(p) { return 'X' + p.x.toFixed(xyDp) + ' Y' + p.y.toFixed(xyDp); };
    var arc = function(from, to, c, ta, tb) {
      var cross = ta.x * tb.y - ta.y * tb.x;
      lines.push((cross < 0 ? 'G2 ' : 'G3 ') + fmtXY(to) + ' I' + (c.x - from.x).toFixed(xyDp) + ' J' + (c.y - from.y).toFixed(xyDp) + ' F' + feedRate);
    };
    var dir = 1;
    for (var k = 0; k < rows.length; k++) {
      var row = rows[k], next = rows[k + 1], end = dir === 1 ? row.hi : row.lo, f = k === 0 ? firstFeed : feedRate;
      if (!next) { lines.push('G1 ' + fmtXY(pt(end, row.b)) + ' F' + f); break; }
      var nEnd = dir === 1 ? next.hi : next.lo, gap = next.b - row.b;
      var r = Math.min(step / 4, maxTurn || Infinity, gap / 2, (row.hi - row.lo) / 2, (next.hi - next.lo) / 2);
      if (Math.abs(end - nEnd) < 1e-9 && r >= 0.01) {
        var p1 = pt(end - dir * r, row.b), p2 = pt(end, row.b + r), p3 = pt(end, next.b - r), p4 = pt(end - dir * r, next.b);
        lines.push('G1 ' + fmtXY(p1) + ' F' + f);
        arc(p1, p2, pt(end - dir * r, row.b + r), pt(dir, 0), pt(0, 1));
        if (next.b - r - (row.b + r) > 1e-9) lines.push('G1 ' + fmtXY(p3) + ' F' + feedRate);
        arc(p3, p4, pt(end - dir * r, next.b - r), pt(0, 1), pt(-dir, 0));
      } else {
        var s = dir === 1 ? Math.min(end, nEnd) : Math.max(end, nEnd);
        lines.push('G1 ' + fmtXY(pt(end, row.b)) + ' F' + f);
        if (Math.abs(s - end) > 1e-9) lines.push('G1 ' + fmtXY(pt(s, row.b)) + ' F' + feedRate);
        lines.push('G1 ' + fmtXY(pt(s, next.b)) + ' F' + feedRate);
        // Past where this row ended, fresh material on both sides: full width.
        if (Math.abs(nEnd - s) > 1e-9) lines.push('G1 ' + fmtXY(pt(nEnd, next.b)) + ' F' + firstFeed);
      }
      dir *= -1;
    }
  }

  // Every pass the same way. Passes step +X (along Y) or +Y (along X), so
  // the uncut stock is on that side; with the spindle clockwise, cutting
  // with it on the bit's left is conventional (as on the Jointer): along Y
  // that runs -Y, along X +X. Climb runs the other way. Between passes:
  // up to the hop height, across to the next start, down at the plunge rate.
  function emitPlanerOneWay(lines, invert, startX, startY, cutW, cutH, step, feedRate, o, firstFeed) {
    var stepDim = invert ? cutH : cutW;
    var numPasses = Math.ceil(stepDim / step) + 1;
    var plus = invert ? !o.climb : o.climb;
    var lo = invert ? startX : startY, hi = invert ? startX + cutW : startY + cutH;
    var from = plus ? lo : hi, to = plus ? hi : lo;
    // The bit arrives at the area's corner at the hop height, not plunged.
    var at = { x: startX, y: startY }, down = false;
    for (var p = 0; p < numPasses; p++) {
      var across = Math.min((invert ? startY : startX) + p * step, (invert ? startY + cutH : startX + cutW));
      var sx = invert ? from : across, sy = invert ? across : from;
      var moved = Math.abs(at.x - sx) > 1e-9 || Math.abs(at.y - sy) > 1e-9;
      if (moved || !down) {
        if (moved) {
          if (down) lines.push('G0 Z' + o.hop);
          lines.push('G0 X' + sx.toFixed(xyDp) + ' Y' + sy.toFixed(xyDp));
        }
        lines.push('G0 Z' + o.approach);
        lines.push('G1 Z' + o.z + ' F' + o.plunge);
        down = true;
      }
      var ex = invert ? to : across, ey = invert ? across : to;
      lines.push('G1 X' + ex.toFixed(xyDp) + ' Y' + ey.toFixed(xyDp) + ' F' + (p === 0 && firstFeed ? firstFeed : feedRate));
      at = { x: ex, y: ey };
    }
  }

  // The outside-in spiral run backwards: plunge where it would end, in the
  // middle, and work out to the corner. Still conventional (the uncut
  // stock stays on the bit's left, now outside it as it turns clockwise).
  function emitSpiralFromInside(lines, startX, startY, cutW, cutH, step, feedRate, o, firstFeed) {
    var fwd = [];
    emitSpiral(fwd, startX, startY, cutW, cutH, step, feedRate);
    var pts = [[startX, startY]];
    fwd.forEach(function(l) {
      var mx = /X(-?[\d.]+)/.exec(l), my = /Y(-?[\d.]+)/.exec(l), prev = pts[pts.length - 1];
      pts.push([mx ? +mx[1] : prev[0], my ? +my[1] : prev[1]]);
    });
    pts.reverse();
    lines.push('G0 X' + pts[0][0].toFixed(xyDp) + ' Y' + pts[0][1].toFixed(xyDp));
    lines.push('G0 Z' + o.approach);
    lines.push('G1 Z' + o.z + ' F' + o.plunge);
    for (var i = 1; i < pts.length; i++) {
      // From the middle out, the first lap (four legs) cuts the full width.
      lines.push('G1 X' + pts[i][0].toFixed(xyDp) + ' Y' + pts[i][1].toFixed(xyDp) + ' F' + (i <= 4 && firstFeed ? firstFeed : feedRate));
    }
    // Out along the first side to clear of the stock (its corner is inside it).
    if (o.leadX != null && o.leadX < startX - 1e-9) lines.push('G1 X' + o.leadX.toFixed(xyDp) + ' Y' + startY.toFixed(xyDp) + ' F' + feedRate);
  }

  function emitSpiral(lines, startX, startY, cutW, cutH, step, feedRate, firstFeed) {
    // The first lap, four legs, cuts the full bit width.
    var legs = 0, F = function() { return legs++ < 4 && firstFeed ? firstFeed : feedRate; };
    // Laps evenly spaced across the shorter side, no farther apart than the
    // stepover, so the last one closes on its center line: a step that
    // didn't divide it left a strip in the middle unsurfaced when the
    // stepover was over half the bit.
    var half = Math.min(cutW, cutH) / 2;
    var effStep = half > 1e-9 ? half / Math.max(1, Math.ceil(half / step - 1e-9)) : 0.1;
    var eps = 1e-9;
    var left = startX, right = startX + cutW;
    var bottom = startY, top = startY + cutH;
    var curX = left, curY = bottom;
    while (right - left > eps && top - bottom > eps) {
      lines.push('G1 X' + right.toFixed(xyDp) + ' Y' + bottom.toFixed(xyDp) + ' F' + F());
      curX = right; curY = bottom;
      bottom += effStep; if (bottom >= top - eps) break;
      lines.push('G1 X' + curX.toFixed(xyDp) + ' Y' + top.toFixed(xyDp) + ' F' + F());
      curY = top;
      right -= effStep; if (left >= right - eps) break;
      lines.push('G1 X' + left.toFixed(xyDp) + ' Y' + curY.toFixed(xyDp) + ' F' + F());
      curX = left;
      top -= effStep; if (bottom >= top - eps) break;
      lines.push('G1 X' + curX.toFixed(xyDp) + ' Y' + bottom.toFixed(xyDp) + ' F' + F());
      curY = bottom;
      left += effStep; if (left >= right - eps) break;
      lines.push('G1 X' + left.toFixed(xyDp) + ' Y' + curY.toFixed(xyDp) + ' F' + F());
      curX = left;
    }
    // The laps closed on the middle: cut along it, from its nearer end.
    var flatY = Math.abs(top - bottom) <= 1e-6, flatX = Math.abs(right - left) <= 1e-6;
    if ((flatY && right - left > -1e-6) || (flatX && top - bottom > -1e-6)) {
      var ends = flatY ? [[left, bottom], [Math.max(left, right), bottom]] : [[left, bottom], [left, Math.max(bottom, top)]];
      if (Math.hypot(ends[1][0] - curX, ends[1][1] - curY) < Math.hypot(ends[0][0] - curX, ends[0][1] - curY)) ends.reverse();
      ends.forEach(function(e) {
        if (Math.abs(e[0] - curX) > 1e-9 || Math.abs(e[1] - curY) > 1e-9) lines.push('G1 X' + e[0].toFixed(xyDp) + ' Y' + e[1].toFixed(xyDp) + ' F' + F());
        curX = e[0]; curY = e[1];
      });
    }
  }

  // Returns the bottom-left corner (world coords) of a `width × height`
  // region given which of its bounding-box corners lands at (0, 0).
  function regionBottomLeft(origin, width, height) {
    switch (origin) {
      case 'front-left':  return { x: 0, y: 0 };
      case 'front-right': return { x: -width, y: 0 };
      case 'back-left':     return { x: 0, y: -height };
      case 'back-right':    return { x: -width, y: -height };
      case 'center':       return { x: -width / 2, y: -height / 2 };
      default:             return { x: 0, y: 0 };
    }
  }

  // === JOINTER ============================================================
  //
  // Straight edge-jointing cut. Removes `trimWidth` of material per pass
  // (perpendicular to feed axis) across `numTrims` passes — total edge
  // removed = trimWidth × numTrims. Each pass:
  //   - rapids to the pass start, the bit's edge Overrun before the stock
  //     and k x trimWidth inside the edge zeroed on (k = 1, 2...)
  //   - plunges to depth, beside the stock
  //   - feeds Length + Overrun past the far end in the chosen cut direction
  //   - retracts; the next trim steps a further trimWidth in (at most the
  //     bit's diameter, or a strip would be left between trims)
  // Single-direction cuts (no zigzag) so climb/conventional stays
  // consistent on every pass.
  //
  // Cut direction, with the spindle clockwise (M3):
  //   conventional — material on the left of the bit's travel, so each
  //                  tooth's chip starts thin (as G42 with M3)
  //   climb        — material on the right, chips start thick (G41)
  //   both         — strokes alternate, conventional first, each starting
  //                  where the last ended (no trip back)
  function generateJointerProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var length = params.length || 0;
    var trimWidth = params.trimWidth || 0;
    var numTrims = Math.max(1, Math.floor(params.numTrims || 1));
    var totalTrim = trimWidth * numTrims;
    var feedAxis = params.feedAxis || 'x';
    var cutDirection = params.cutDirection || 'conventional';
    // Origin = the side of the material the operator zeros on. Material
    // extends AWAY from that side, so stepover goes into +perpendicular
    // (front/left) or -perpendicular (back/right).
    var origin = params.origin || (feedAxis === 'x' ? 'front' : 'left');
    var stepDir = (origin === 'front' || origin === 'left') ? 1 : -1;
    var overrun = params.overrun || 0;
    var depth = params.depth, depthOfCut = params.depthOfCut;
    var bitDiameter = params.bitDiameter;
    var feedRate = params.feedRate, plungeFeedRate = params.plungeFeedRate;

    // Feed start/end along feed axis: the bit's edge Overrun past each
    // end of the stock, so it plunges and leaves beside it. The
    // material is on the stepDir side; conventional keeps it on the left
    // of the travel: +X when it's at +Y, -Y when it's at +X.
    var bitRadius = (bitDiameter || 0) / 2;
    var feedStart = -(overrun + bitRadius);
    var feedEnd = length + overrun + bitRadius;
    var plusIsConventional = feedAxis === 'x' ? stepDir > 0 : stepDir < 0;
    if ((cutDirection === 'climb') === plusIsConventional) {
      var tmp = feedStart; feedStart = feedEnd; feedEnd = tmp;
    }

    var lines = programHeader(params, {
      shapeLabel: 'Jointer',
      extraComments: [
        'Length: ' + length + unitsLabel + ' along ' + feedAxis.toUpperCase() + '-axis',
        'Trim: ' + trimWidth + unitsLabel + ' x ' + numTrims +
          ' pass' + (numTrims === 1 ? '' : 'es') + ' = ' + totalTrim + unitsLabel + ' total',
        'Cut Direction: ' + cutDirection,
        'Side to Cut: ' + origin,
        'Overrun: ' + overrun + unitsLabel,
        'Depth: ' + depth + unitsLabel + ', Step: ' + depthOfCut + unitsLabel
      ]
    });

    if (!(bitDiameter > 0) || trimWidth <= 0 || numTrims < 1 || length <= 0) {
      lines.push('(WARNING: invalid parameters; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    // Wider than the bit, a trim would leave a strip uncut beside the last.
    if (trimWidth > bitDiameter + 1e-9) {
      lines.push('(WARNING: Trim Width is more than the bit diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);

    // Single-direction cuts per pass (no zigzag) so climb/conventional
    // stays consistent every pass. Between passes: retract, return to
    // start, step over into material by trimWidth.
    var stroke = 0;
    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      var z = -nextDepth;
      lines.push('(Pass Z' + z.toFixed(3) + ')');
      for (var i = 0; i < numTrims; i++) {
        // The bit's edge (i + 1) trims into the stock from X0 / Y0; its
        // center a radius back out.
        var stepOffset = ((i + 1) * trimWidth - bitRadius) * stepDir;
        // Both Ways: every other stroke runs back, from where the last ended.
        var back = cutDirection === 'both' && stroke++ % 2 === 1;
        var a = back ? feedEnd : feedStart, b = back ? feedStart : feedEnd;
        var fromX, fromY, toX, toY;
        if (feedAxis === 'x') {
          fromX = a; fromY = stepOffset;
          toX = b;   toY = stepOffset;
        } else {
          fromX = stepOffset; fromY = a;
          toX = stepOffset;   toY = b;
        }
        lines.push('(Trim ' + (i + 1) + '/' + numTrims + ')');
        lines.push('G0 X' + fromX.toFixed(xyDp) + ' Y' + fromY.toFixed(xyDp));
        lines.push('G0 Z' + safeHeight);
        // Rapid to just above the floor the previous pass left: this spot
        // is already cut that deep, so only the new step is plunged slowly.
        lines.push('G0 Z' + (parseFloat(slowPlungeStart) - currentDepth).toFixed(3));
        lines.push('G1 Z' + z.toFixed(3) + ' F' + plungeFeedRate);
        lines.push('G1 X' + toX.toFixed(xyDp) + ' Y' + toY.toFixed(xyDp) + ' F' + feedRate);
        lines.push('G0 Z' + safeHeight);
      }
      currentDepth = nextDepth;
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // === CUTTER =============================================================
  // Cold-saw-style parting cut. Tool feeds along the FEED axis (X or Y)
  // for `cuttingLength`. The cut line sits on the PERPENDICULAR axis at
  // `targetSize + bitRadius` so the kept material has exactly `targetSize`
  // on that perpendicular axis. Origin (front/back or left/right) picks
  // which side of workpiece zero the cut sits on.
  // A chamfer on the edge of the piece a Cutter program kept: along the cut
  // line, outside the piece (the slot the cut left is the Cut Bit wide), out
  // along the Cutting Length and back each pass. The origin and Target Size
  // place the edge as the Cutter program did.
  function cutterChamferPlan(params) {
    return chamferPlan(Object.assign({}, params, { cutType: 'outer' }), Infinity);
  }
  function generateCutterChamferProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var feedAxis = params.axis || 'x', origin = params.origin || (feedAxis === 'x' ? 'front' : 'left');
    var perpDir = (origin === 'front' || origin === 'left') ? 1 : -1;
    var target = params.targetSize || 0, length = params.cuttingLength || 0;
    var edge = Object.assign({}, params, { cutType: 'outer' });
    var plan = cutterChamferPlan(params);
    var extras = chamferComments(edge, plan, 'the edge of the ' + target + unitsLabel + ' piece', origin);
    extras.push('Along ' + feedAxis.toUpperCase() + ', ' + length + unitsLabel + ', out and back');
    var start = chamferProgramStart(edge, plan, 'Cutter chamfer', extras);
    var lines = start.lines;
    if (start.refused) return lines.join('\n');
    if (!(target >= 0) || !(length > 0)) {
      lines.push('(WARNING: invalid parameters; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    var at = perpDir * (target + plan.inset);
    var a = feedAxis === 'x' ? { x: 0, y: at } : { x: at, y: 0 };
    var b = feedAxis === 'x' ? { x: length, y: at } : { x: at, y: length };
    var segs = [];
    pushLine(segs, a, b);
    pushLine(segs, b, a);
    emitChamferPasses(lines, edge, plan, segs, a);
    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function generateCutterProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) return generateCutterChamferProgram(params);
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var feedAxis = params.axis || 'x';           // tool travel direction
    var target = params.targetSize || 0;          // perpendicular-axis final dim
    var cuttingLength = params.cuttingLength || 0;
    var cutDirection = params.cutDirection || 'conventional';
    var origin = params.origin || (feedAxis === 'x' ? 'front' : 'left');
    var depth = params.depth, depthOfCut = params.depthOfCut;
    var bitDiameter = params.bitDiameter;
    var bitRadius = bitDiameter / 2;
    var feedRate = params.feedRate, plungeFeedRate = params.plungeFeedRate;

    var perpAxis = feedAxis === 'x' ? 'y' : 'x';
    // Origin front/left → material on +perp side, cut line at +target+r.
    // Origin back/right → material on -perp side, cut line at -(target+r).
    var perpDir = (origin === 'front' || origin === 'left') ? 1 : -1;
    var cutPos = perpDir * (target + bitRadius);
    // Finish Pass: the depth passes run this much further into the waste,
    // then one pass at full depth on the cut line takes it off the kept
    // edge, so it's cut in one go: depth passes that deflect differently
    // (Both Ways alternates climb and conventional) leave no step on it.
    // That pass is conventional. It must be less than the bit's radius.
    // A pen or drag knife doesn't bend away from the line: no finish pass.
    var noSpin = straightEntry(params);
    var finish = noSpin ? 0 : Math.max(0, params.finishAllowance || 0);
    var finishBad = finish > 0 && !(finish < bitRadius);
    if (finishBad) finish = 0;
    var roughPos = perpDir * (target + bitRadius + finish);
    // Feed positions along feed axis: 0 → cuttingLength, or back. The cut
    // is a full slot; Cut Direction is for the kept piece's edge, on the
    // origin side of the bit. With the spindle clockwise (M3) conventional
    // keeps that piece on the left of the travel: -X from a front origin,
    // +Y from a left one, the other way from back / right. Both Ways
    // alternates the depth passes, conventional first.
    // From a radius and 2 mm before the stock (the corner is at 0), so
    // the bit plunges beside it.
    var feedFrom = -(bitRadius + (isImperial ? 2 / 25.4 : 2));
    var feedTo = cuttingLength;
    var plusIsConventional = feedAxis === 'x' ? perpDir < 0 : perpDir > 0;
    var convFrom = plusIsConventional ? feedFrom : feedTo, convTo = plusIsConventional ? feedTo : feedFrom;
    if ((cutDirection === 'climb') === plusIsConventional) {
      var tmp = feedFrom; feedFrom = feedTo; feedTo = tmp;
    }

    var lines = programHeader(params, {
      shapeLabel: 'Cutter',
      extraComments: [
        'Cut Axis: ' + feedAxis.toUpperCase() +
          ' (tool travels ' + cuttingLength + unitsLabel + ')',
        'Cut Line: ' + perpAxis.toUpperCase() + '=' + cutPos.toFixed(3) + unitsLabel +
          ' (target ' + target + unitsLabel + ' + bit radius, sign from origin)',
        'Cut Direction: ' + cutDirection,
        finish > 0 ? 'Finish Pass: ' + +finish.toFixed(isImperial ? 4 : 3) + unitsLabel +
          ' into the waste, then one full-depth pass on the line'
          : finishBad ? 'WARNING: Finish Pass ignored: it must be less than the bit radius'
          : noSpin && params.finishAllowance > 0 ? 'Finish Pass: none, for a ' + noSpin : 'Finish Pass: none',
        'Origin (start side): ' + origin,
        'Depth: ' + depth + unitsLabel + ', Step: ' + depthOfCut + unitsLabel
      ]
    });

    if (bitDiameter <= 0 || !(target >= 0) || cuttingLength <= 0) {
      lines.push('(WARNING: invalid parameters; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);

    // Both Ways: every other pass runs back, from where the last ended.
    var pass = 0;
    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      var z = -nextDepth;
      var back = cutDirection === 'both' && pass++ % 2 === 1;
      var a = back ? feedTo : feedFrom, b = back ? feedFrom : feedTo;
      var fromX, fromY, toX, toY;
      if (feedAxis === 'x') {
        // Feed along X, cut line at Y = roughPos.
        fromX = a; toX = b; fromY = roughPos; toY = roughPos;
      } else {
        // Feed along Y, cut line at X = roughPos.
        fromY = a; toY = b; fromX = roughPos; toX = roughPos;
      }
      lines.push('(Pass Z' + z.toFixed(3) + ')');
      lines.push('G0 X' + fromX.toFixed(xyDp) + ' Y' + fromY.toFixed(xyDp));
      lines.push('G0 Z' + safeHeight);
      // Rapid to just above the floor the previous pass left: this spot
      // is already cut that deep, so only the new step is plunged slowly.
      lines.push('G0 Z' + (parseFloat(slowPlungeStart) - currentDepth).toFixed(3));
      lines.push('G1 Z' + z.toFixed(3) + ' F' + plungeFeedRate);
      lines.push('G1 X' + toX.toFixed(xyDp) + ' Y' + toY.toFixed(xyDp) + ' F' + feedRate);
      lines.push('G0 Z' + safeHeight);
      currentDepth = nextDepth;
    }
    if (finish > 0) {
      // Fed along the cut line at full depth. It plunges from above the top
      // at either end: the line is Finish Pass into what the depth passes
      // left, and the stock may reach the bit there (past Cutting Length at
      // the far end; at the near end when X0 isn't on the stock's edge).
      var fz = -depth;
      var fRapid = parseFloat(slowPlungeStart);
      var f0 = feedAxis === 'x' ? { x: convFrom, y: cutPos } : { x: cutPos, y: convFrom };
      var f1 = feedAxis === 'x' ? { x: convTo, y: cutPos } : { x: cutPos, y: convTo };
      lines.push('(Finish pass Z' + fz.toFixed(3) + ')');
      lines.push('G0 X' + f0.x.toFixed(xyDp) + ' Y' + f0.y.toFixed(xyDp));
      lines.push('G0 Z' + safeHeight);
      lines.push('G0 Z' + fRapid.toFixed(3));
      lines.push('G1 Z' + fz.toFixed(3) + ' F' + plungeFeedRate);
      lines.push('G1 X' + f1.x.toFixed(xyDp) + ' Y' + f1.y.toFixed(xyDp) + ' F' + feedRate);
      lines.push('G0 Z' + safeHeight);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // ---------- CORNER ----------
  // Style Radius rounds one outside corner of the stock: a rounded
  // rectangle's corner arc, alone. X0 Y0 is on the corner (params.corner:
  // front-left, front-right, back-left or back-right) and the stock runs
  // away from it. Worked out with the stock at +X +Y and mirrored after.
  // Like an Arc Slot's center line: at each depth one 90 degree arc about
  // the corner arc's center (R, R), the bit's edge Finish Pass outside the
  // radius, so the corner's waste comes off as a loose offcut on the last
  // depth (when it's bigger than the slot; else it's all milled away).
  // Then one finishing arc at full depth with the bit's edge on the radius.
  // Each arc starts and ends beside the stock, with a lead-in and out 2 mm
  // (0.08 in) along the radius: every plunge is in the air, clear of the
  // kept faces, so X0 Y0 zeroed a little into the stock is cut at the feed.
  // Style Angled takes the corner off straight instead, from cutX along the
  // X edge to cutY along the Y edge, the same way: a pass per depth, then the
  // finishing one. Its two new corners are crisp (the bit runs straight on
  // past them) or rounded to edgeRadius, tangent to the face and the edge.
  function cornerRadiusPlan(params) {
    var angled = params.style === 'angled';
    var R = params.radius || 0, r = (params.bitDiameter || 0) / 2;
    var a = params.cutX || 0, b = params.cutY || 0, h = Math.hypot(a, b);
    var finish = straightEntry(params) ? 0 : Math.max(0, params.finishAllowance || 0);
    if (!(r > 0) || finish >= r || !(angled ? a > 0 && b > 0 : R > 0)) return null;
    var most = cornerEdgeRadiusMax(a, b), edgeR = Math.max(0, params.edgeRadius || 0);
    if (angled && edgeR > most * 1.0001) return null;
    // 1 to 89 degrees (a little over, for distances rounded for display):
    // past that the cut is a sliver along one edge.
    var deg = Math.atan2(b, a) * 180 / Math.PI;
    if (angled && !(deg > 0.97 && deg < 89.03)) return null;
    var corner = params.corner || 'front-left';
    return { angled: angled, R: R, a: a, b: b, h: h, edgeR: Math.min(edgeR, most), r: r,
             rough: r + finish, finish: finish > 1e-9 ? r : 0,
             sx: /right/.test(corner) ? -1 : 1, sy: /back/.test(corner) ? -1 : 1 };
  }

  // The most an angled corner's two new corners can be rounded: their arcs
  // meet and the straight face is gone, which leaves one plain rounded corner.
  function cornerEdgeRadiusMax(a, b) { return (a + b + Math.hypot(a, b)) / 2; }

  // How far the stock's corner is from the finished edge, rounding included:
  // the edge is e out from the line between its arcs' centers.
  function cornerReach(plan) {
    var a = plan.a, b = plan.b, h = plan.h, e = plan.edgeR;
    if (!plan.angled) return plan.R * (Math.SQRT2 - 1);
    var x0 = e, y0 = b + e * (h - b) / a, dx = a + e * (h - a) / b - x0, dy = e - y0, len2 = dx * dx + dy * dy;
    var t = len2 > 1e-12 ? Math.max(0, Math.min(1, -(x0 * dx + y0 * dy) / len2)) : 0;
    return Math.hypot(x0 + t * dx, y0 + t * dy) - e;
  }

  // The bit's center for one pass, d out from the finished edge, with the
  // stock at +X +Y: from beside the edge along Y (end 0) round to beside the
  // edge along X (end 1), counterclockwise about the part. Each point after
  // the first ends a line, or an arc when it has a center (cx, cy).
  function cornerPath(plan, d, lead) {
    var R = plan.R, a = plan.a, b = plan.b, h = plan.h, e = plan.edgeR;
    if (!plan.angled) {
      return [{ x: -d - lead, y: R }, { x: -d, y: R }, { x: R, y: -d, cx: R, cy: R }, { x: R, y: -d - lead }];
    }
    // The face runs from (0, b) to (a, 0); (nx, ny) points out of the part.
    var nx = -b / h, ny = -a / h, path;
    if (e > 1e-9) {
      // The arcs' centers, e in from the face and from each edge.
      var by = b + e * (h - b) / a, ax = a + e * (h - a) / b;
      path = [{ x: -d - lead, y: by }, { x: -d, y: by },
              { x: e + (e + d) * nx, y: by + (e + d) * ny, cx: e, cy: by },
              { x: ax + (e + d) * nx, y: e + (e + d) * ny },
              { x: ax, y: -d, cx: ax, cy: e }, { x: ax, y: -d - lead }];
      // As big as fits: no straight face between the arcs.
      if (Math.hypot(path[3].x - path[2].x, path[3].y - path[2].y) < 1e-6) path.splice(3, 1);
      return path;
    }
    // Crisp: straight on past each end until the bit is clear of the stock.
    // At a shallow angle that would run far along the edge, so there it goes
    // on a bit's width, then straight out from the edge.
    var far = 2 * plan.r + lead, out = d + lead;
    var need0 = (out * h - d * b) / a, need1 = (out * h - d * a) / b;
    var run0 = Math.min(need0, far), run1 = Math.min(need1, far);
    var p0 = { x: d * nx - run0 * a / h, y: b + d * ny + run0 * b / h };
    var p1 = { x: a + d * nx + run1 * a / h, y: d * ny - run1 * b / h };
    path = [p0, p1];
    if (need0 > far) path.unshift({ x: -out, y: p0.y });
    if (need1 > far) path.push({ x: p1.x, y: -out });
    return path;
  }

  function generateCornerProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var corner = params.corner || 'front-left';
    var cutDirection = params.cutDirection || 'conventional';
    var depth = params.depth, depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate, plungeFeedRate = params.plungeFeedRate;
    // A pen or drag knife doesn't bend away from the line: no finish pass.
    var noSpin = straightEntry(params);
    var finish = noSpin ? 0 : Math.max(0, params.finishAllowance || 0);
    var plan = cornerRadiusPlan(params);
    function num(v) { return +(+v || 0).toFixed(isImperial ? 4 : 3); }

    var lines = programHeader(params, {
      shapeLabel: params.style === 'angled' ? 'Angled Corner' : 'Corner Radius',
      extraComments: [
        'Corner: ' + corner + ' (X0 Y0 on it)',
        params.style === 'angled'
          ? 'Cut off: ' + num(params.cutX) + unitsLabel + ' along X, ' + num(params.cutY) + unitsLabel + ' along Y'
          : 'Radius: ' + num(params.radius) + unitsLabel,
        params.style === 'angled' && 'Cut Angle: ' +
            +(Math.atan2(params.cutY || 0, params.cutX || 0) * 180 / Math.PI).toFixed(2) + ' deg from the X edge',
        params.style === 'angled' && 'Corner Radius: ' + num(params.edgeRadius) + unitsLabel,
        'Finish Pass: ' + (finish > 1e-9 ? num(finish) + unitsLabel + ', one pass at full depth'
          : noSpin && params.finishAllowance > 0 ? 'none, for a ' + noSpin : 'none'),
        'Cut Direction: ' + cutDirection,
        'Depth: ' + num(depth) + unitsLabel + ', Step: ' + num(depthOfCut) + unitsLabel
      ].filter(Boolean)
    });

    if (!plan || !(depth > 0) || !(depthOfCut > 0)) {
      lines.push('(WARNING: invalid parameters; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = isImperial ? (2 * 0.0393701) : 2;
    var lead = isImperial ? 0.08 : 2;
    var sx = plan.sx, sy = plan.sy;
    // Conventional keeps the part on the left of the travel with the spindle
    // clockwise: counterclockwise about it, G3. Mirroring one axis turns
    // that round. Both Ways alternates the depth passes, conventional
    // first; its finishing pass, the one that leaves the edge, is always
    // conventional.
    var pass = 0, here = null;
    function cornerPass(d, z, floor, finishing) {
      var ccw = cutDirection === 'climb' ? false
        : cutDirection === 'both' && !finishing ? pass % 2 === 0 : true;
      pass++;
      var up = ccw === (sx * sy > 0), path = cornerPath(plan, d, lead), n = path.length;
      function at(i) { var p = path[up ? i : n - 1 - i]; return { x: sx * p.x, y: sy * p.y }; }
      var s = at(0);
      if (here && here.end === (up ? 0 : 1)) {
        // Still down on this pass's edge (Both Ways): across beside the
        // stock to the new start, then down.
        if (Math.hypot(s.x - here.x, s.y - here.y) > 1e-9) lines.push('G1 X' + fixed(s.x, 5) + ' Y' + fixed(s.y, 5) + ' F' + feedRate);
        if (here.z > z + 1e-9) lines.push('G1 Z' + z.toFixed(3) + ' F' + plungeFeedRate);
      } else {
        if (here) lines.push('G0 Z' + safeHeight);
        lines.push('G0 X' + fixed(s.x, 5) + ' Y' + fixed(s.y, 5));
        if (!here) lines.push('G0 Z' + safeHeight);
        lines.push('G0 Z' + (slowPlungeStart - floor).toFixed(3));
        lines.push('G1 Z' + z.toFixed(3) + ' F' + plungeFeedRate);
      }
      // In to the edge, along it, and out beside the stock.
      for (var i = 1, fed = false; i < n; i++) {
        var from = at(i - 1), to = at(i), seg = path[up ? i : n - i];
        // Nowhere to go once rounded (an arc to its own start is a full turn).
        if (fixed(to.x, 5) === fixed(from.x, 5) && fixed(to.y, 5) === fixed(from.y, 5)) continue;
        lines.push((seg.cx == null ? 'G1' : ccw ? 'G3' : 'G2') + ' X' + fixed(to.x, 5) + ' Y' + fixed(to.y, 5) +
          (seg.cx == null ? '' : ' I' + fixed(sx * seg.cx - from.x, 5) + ' J' + fixed(sy * seg.cy - from.y, 5)) +
          (fed ? '' : ' F' + feedRate));
        fed = true;
      }
      var e = at(n - 1);
      here = { end: up ? 1 : 0, z: z, x: e.x, y: e.y };
    }
    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      lines.push('(Pass Z' + (-nextDepth).toFixed(3) + ')');
      cornerPass(plan.rough, -nextDepth, currentDepth);
      currentDepth = nextDepth;
    }
    if (plan.finish) {
      lines.push('(Finish pass Z' + (-depth).toFixed(3) + ')');
      cornerPass(plan.finish, -depth, depth, true);
    }
    lines.push('G0 Z' + safeHeight);

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // ---------- POLYGON ----------
  // Regular N-sided polygon (3–12 sides) sized by circumscribed
  // radius (center-to-vertex). Straight-line perimeter cut with
  // multi-pass depth. Cut-type offset is computed against the
  // apothem so bit-radius compensation is consistent regardless of
  // side count: apothem = R × cos(π/n).
  function computePolygonGeom(params, offsetX, offsetY, extraRotDeg) {
    var radius = params.radius != null ? params.radius : (params.diameter || 0) / 2;
    var sides = Math.max(3, Math.min(12, Math.floor(params.sides || 6)));
    var cutType = params.cutType || 'inner';
    var toolRadius = params.bitDiameter / 2;
    var apothem = radius * Math.cos(Math.PI / sides);

    var shrinkInward = (cutType === 'inner' || cutType === 'clearing');
    var newApothem = shrinkInward ? apothem - toolRadius : apothem + toolRadius;
    var pathRadius = newApothem / Math.cos(Math.PI / sides);

    var startDeg = (params.startAngleDeg || 0) + (extraRotDeg || 0);
    var startAngle = Math.PI / sides - Math.PI / 2 + startDeg * Math.PI / 180;

    // Corner Radius (on the part): each corner is an arc tangent to both
    // edges. The arc centers are the vertices of a smaller "core" polygon
    // whose apothem is the part's minus the radius, and the tool path is
    // that core grown by (tool path apothem - core apothem). When that is
    // 0 or less (an inner cut whose corner radius is no bigger than the
    // bit's) the sharp path stays: the bit rounds the corner itself.
    var cornerR = Math.max(0, Math.min(params.cornerRadius || 0, apothem));
    var coreApothem = apothem - cornerR;
    var arcR = cornerR > 0 ? newApothem - coreApothem : 0;

    // Origin is handled by the pattern loop via computePatternAnchorShift;
    // this fn just centers the polygon at the passed offset.
    return {
      cx: (offsetX || 0),
      cy: (offsetY || 0),
      pathRadius: pathRadius,
      sides: sides,
      toolRadius: toolRadius,
      startAngle: startAngle,
      cornerR: cornerR,
      coreApothem: coreApothem,
      arcR: arcR > 1e-9 ? arcR : 0
    };
  }

  function polygonVertices(cx, cy, radius, sides, startAngle) {
    var pts = [];
    for (var i = 0; i < sides; i++) {
      var theta = startAngle + i * 2 * Math.PI / sides;
      pts.push({ x: cx + radius * Math.cos(theta), y: cy + radius * Math.sin(theta) });
    }
    return pts;
  }

  // A rounded polygon path, CCW, starting where vertex 0's corner arc
  // begins: an arc of radius arcR about each core vertex (spanning the
  // corner's 360/sides degrees), then a straight edge to the next arc.
  function roundedPolygonSegments(cx, cy, coreApothem, arcR, sides, startAngle) {
    var half = Math.PI / sides;
    var core = polygonVertices(cx, cy, coreApothem / Math.cos(half), sides, startAngle);
    var segs = [];
    function at(i, a) { return { x: core[i].x + arcR * Math.cos(a), y: core[i].y + arcR * Math.sin(a) }; }
    for (var i = 0; i < sides; i++) {
      var theta = startAngle + i * 2 * half;
      segs.push({ type: 'arc', cx: core[i].x, cy: core[i].y, r: arcR,
                  a0: theta - half, a1: theta + half, len: arcR * 2 * half });
      pushLine(segs, at(i, theta + half), at((i + 1) % sides, theta + half));
    }
    return segs;
  }

  // Start point of a segment path.
  function segmentStart(seg) {
    return seg.type === 'line' ? { x: seg.x0, y: seg.y0 }
      : { x: seg.cx + seg.r * Math.cos(seg.a0), y: seg.cy + seg.r * Math.sin(seg.a0) };
  }

  // One full lap of a segment path at the current Z. Line ends are
  // written at 5 decimals like the arcs, since each one is where an arc
  // starts (see the note at the top of the file).
  function emitSegmentLap(lines, segs, feedRate) {
    for (var i = 0; i < segs.length; i++) {
      var seg = segs[i], feed = i === 0 ? ' F' + feedRate : '';
      if (seg.type === 'line') lines.push('G1 X' + fixed(seg.x1, 5) + ' Y' + fixed(seg.y1, 5) + feed);
      else emitSegmentPiece(lines, seg, 0, seg.len, feed);
    }
  }

  function generatePolygonProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) {
      return params.kind === 'star' ? generateStarChamferProgram(params) : generatePolygonChamferProgram(params);
    }
    if (params.kind === 'star') return generateStarProgram(params);
    if ((params.cutType || 'inner') === 'clearing') {
      return generatePolygonClearingProgram(params);
    }
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var baseGeom = computePolygonGeom(params);
    var concentric = concentricPlan(params, 'polygon', concentricFits('polygon'));
    var polyBox = concentricBbox(polygonShapeBbox(params), concentric, 'polygon');

    var polyDiameter = params.diameter != null ? params.diameter : params.radius * 2;
    var extras = [
      'Sides: ' + baseGeom.sides,
      'Diameter: ' + (params.sizeMode === 'flats' || params.sizeMode === 'edge'
        ? parseFloat(polyDiameter.toFixed(4)) + unitsLabel + ' (circumscribed; ' + params.sizeValue + unitsLabel +
          (params.sizeMode === 'flats' ? ' across flats)' : ' edge length)')
        : polyDiameter + unitsLabel + ' (circumscribed)'),
      'Start Angle: ' + (params.startAngleDeg || 0) + '°' +
        (baseGeom.cornerR > 0 || bitCornerNote(params, unitsLabel)
          ? ', Corner Radius: ' + baseGeom.cornerR + unitsLabel + bitCornerNote(params, unitsLabel) : ''),
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Origin: ' + resolveShapeOrigin(params, positions, polyBox, polygonCorners(params)).label
    ];
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    extras.push.apply(extras, concentricNotes(params, concentric, unitsLabel));
    var tabNotes = tabHeaderNotes(params, polygonSegments(baseGeom), extras);

    var lines = programHeader(params, {
      shapeLabel: 'Polygon (' + baseGeom.sides + '-sided)' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (baseGeom.pathRadius <= NOTHING_EPS) {
      lines.push('(WARNING: polygon smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, tabNotes);
    lines.push.apply(lines, startupBlock(params));

    var shift = resolveShapeOrigin(params, positions, polyBox, polygonCorners(params)).shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      concentric.list.forEach(function(ec) {
        if (concentric.list.length > 1) lines.push(concentricComment(ec, concentric));
        emitOnePolygon(lines, ec.params, computePolygonGeom(ec.params, mx + ec.dx, my + ec.dy, (pos.rotDeg || 0) + ec.turn));
      });
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOnePolygon(lines, params, geom) {
    var verts = polygonVertices(geom.cx, geom.cy, geom.pathRadius, geom.sides, geom.startAngle);
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;
    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);

    var rounded = geom.arcR > 0;
    var roundSegs = rounded ? polygonSegments(geom) : null;
    if (rounded) {
      var start = segmentStart(roundSegs[0]);
      lines.push('G0 X' + fixed(start.x, 5) + ' Y' + fixed(start.y, 5));
    } else {
      lines.push('G0 X' + verts[0].x.toFixed(xyDp) + ' Y' + verts[0].y.toFixed(xyDp));
    }
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + slowPlungeStart);

    var tabs = tabSettings(params);
    var bones = !rounded && cornerRelief(params) ? cornerReliefSegments(polygonSegments(geom), cornerRelief(params), geom.toolRadius, params.cornerRadius, true) : null;
    var segs = tabs ? (roundSegs || bones || polygonSegments(geom)) : null;
    var intervals = tabs ? tabIntervals(segs, tabs, params.bitDiameter) : [];
    var tabTop = intervals.length ? depth - tabs.height : null;
    if (cutsClockwise(params)) {
      intervals = tabsWay(intervals, segs || [], true);
      segs = lapWay(segs, true);
      bones = lapWay(roundSegs || bones || polygonSegments(geom), true);
      roundSegs = null;
    }

    var levels = depthLevels(depth, depthOfCut, tabTop);
    for (var l = 0; l < levels.length; l++) {
      if (tabTop != null && levels[l] > tabTop + 1e-6) {
        emitTabbedLap(lines, segs, intervals, -levels[l], -tabTop, feedRate, plungeFeedRate, l ? -levels[l - 1] : 0);
        continue;
      }
      rampIn(lines, roundSegs || bones || polygonSegments(geom), l ? -levels[l - 1] : 0, -levels[l], Infinity, feedRate, plungeFeedRate);
      if (rounded || bones) {
        emitSegmentLap(lines, roundSegs || bones, feedRate);
        continue;
      }
      for (var i = 1; i <= verts.length; i++) {
        var v = verts[i % verts.length];
        lines.push('G1 X' + v.x.toFixed(xyDp) + ' Y' + v.y.toFixed(xyDp) + ' F' + feedRate);
      }
    }

    lines.push('G0 Z' + safeHeight);
  }

  // ---------- POLYGON (CLEARING) ----------
  function generatePolygonClearingProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var baseGeom = computePolygonGeom(params);
    var stepoverPct = params.stepoverPct || 40;
    var step = params.bitDiameter * (stepoverPct / 100);
    var polyDiameter = params.diameter != null ? params.diameter : params.radius * 2;

    var extras = [
      'Sides: ' + baseGeom.sides,
      'Diameter: ' + (params.sizeMode === 'flats' || params.sizeMode === 'edge'
        ? parseFloat(polyDiameter.toFixed(4)) + unitsLabel + ' (circumscribed; ' + params.sizeValue + unitsLabel +
          (params.sizeMode === 'flats' ? ' across flats)' : ' edge length)')
        : polyDiameter + unitsLabel + ' (circumscribed)'),
      'Start Angle: ' + (params.startAngleDeg || 0) + '°' +
        (baseGeom.cornerR > 0 || bitCornerNote(params, unitsLabel)
          ? ', Corner Radius: ' + baseGeom.cornerR + unitsLabel + bitCornerNote(params, unitsLabel) : ''),
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Stepover: ' + stepoverPct + '% (' + step.toFixed(3) + unitsLabel + ')',
      straightEntry(params) ? null : 'Entry: ramp along the innermost ring',
      'Origin: ' + resolveShapeOrigin(params, positions, polygonShapeBbox(params), polygonCorners(params)).label
    ].filter(Boolean);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));

    var lines = programHeader(params, {
      shapeLabel: 'Polygon (' + baseGeom.sides + '-sided, clearing)' +
                  (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (baseGeom.pathRadius <= NOTHING_EPS) {
      lines.push('(WARNING: polygon smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    if (step <= 0) {
      lines.push('(WARNING: stepover produced non-positive distance; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var shift = resolveShapeOrigin(params, positions, polygonShapeBbox(params), polygonCorners(params)).shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      var geom = computePolygonGeom(params, mx, my, pos.rotDeg);
      emitOnePolygonClearing(lines, params, geom, step);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOnePolygonClearing(lines, params, geom, step) {
    if (geom.cornerR > 0) return emitOnePolygonClearingRounded(lines, params, geom, step);
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;
    var cw = cutsClockwise(params);

    var cosHalfAngle = Math.cos(Math.PI / geom.sides);
    var apoOuter = geom.pathRadius * cosHalfAngle;
    var apoMin = geom.toolRadius;
    var radii = [];
    var apo = apoOuter;
    var ringStep = clearingRingStep(step, geom.toolRadius, geom.sides);
    while (apo > 0) {
      radii.push(apo / cosHalfAngle);
      if (apo <= apoMin) break;
      if (apo - ringStep > 1e-9) apo -= ringStep;
      // A last ring that would close up stops a bit radius from the middle.
      else if (apo - apoMin > 1e-9) apo = apoMin;
      else break;
    }
    radii.reverse();

    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    var innerVerts = polygonVertices(geom.cx, geom.cy, radii[0], geom.sides, geom.startAngle);

    lines.push('G0 X' + innerVerts[0].x.toFixed(xyDp) + ' Y' + innerVerts[0].y.toFixed(xyDp));
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + slowPlungeStart);

    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      rampIn(lines, lapWay(polygonSegments({ cx: geom.cx, cy: geom.cy, pathRadius: radii[0], sides: geom.sides, startAngle: geom.startAngle }), cw),
             -currentDepth, -nextDepth, Infinity, feedRate, plungeFeedRate);

      for (var r = 0; r < radii.length; r++) {
        var verts = polygonVertices(geom.cx, geom.cy, radii[r], geom.sides, geom.startAngle);
        if (r > 0) {
          lines.push('G1 X' + verts[0].x.toFixed(xyDp) + ' Y' + verts[0].y.toFixed(xyDp) +
                     ' F' + plungeFeedRate);
        }
        var relieved = r === radii.length - 1 && cornerRelief(params);
        if (relieved || cw) {
          var ring = [];
          for (var vi = 0; vi < verts.length; vi++) pushLine(ring, verts[vi], verts[(vi + 1) % verts.length]);
          emitSegmentLap(lines, lapWay(relieved ? cornerReliefSegments(ring, cornerRelief(params), geom.toolRadius, params.cornerRadius, true) : ring, cw), feedRate);
          continue;
        }
        for (var i = 1; i <= verts.length; i++) {
          var v = verts[i % verts.length];
          lines.push('G1 X' + v.x.toFixed(xyDp) + ' Y' + v.y.toFixed(xyDp) + ' F' + feedRate);
        }
      }

      currentDepth = nextDepth;
      if (currentDepth < depth - 1e-6) {
        lines.push('G0 X' + innerVerts[0].x.toFixed(xyDp) + ' Y' + innerVerts[0].y.toFixed(xyDp));
      }
    }

    lines.push('G0 Z' + safeHeight);
  }

  // Clearing with rounded corners: the same rings as above (tool path
  // apothems stepping in from the outside), but each ring larger than
  // the core polygon is a rounded path about the core vertices; the
  // rings inside it stay sharp.
  function emitOnePolygonClearingRounded(lines, params, geom, step) {
    var depth = params.depth;
    var depthOfCut = params.depthOfCut;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;
    var half = Math.PI / geom.sides;

    var apos = [];
    var apo = geom.pathRadius * Math.cos(half);
    var ringStep = clearingRingStep(step, geom.toolRadius, geom.sides);
    while (apo > 0) {
      apos.push(apo);
      if (apo <= geom.toolRadius) break;
      if (apo - ringStep > 1e-9) apo -= ringStep;
      else if (apo - geom.toolRadius > 1e-9) apo = geom.toolRadius;
      else break;
    }
    apos.reverse();
    var rings = apos.map(function(a) {
      if (a > geom.coreApothem + 1e-9) {
        return roundedPolygonSegments(geom.cx, geom.cy, geom.coreApothem, a - geom.coreApothem, geom.sides, geom.startAngle);
      }
      var v = polygonVertices(geom.cx, geom.cy, a / Math.cos(half), geom.sides, geom.startAngle), segs = [];
      for (var i = 0; i < v.length; i++) pushLine(segs, v[i], v[(i + 1) % v.length]);
      return segs;
    });
    if (cornerRelief(params) && rings.length) {
      rings[rings.length - 1] = cornerReliefSegments(rings[rings.length - 1], cornerRelief(params), geom.toolRadius, params.cornerRadius, true);
    }
    if (cutsClockwise(params)) rings = rings.map(function(ring) { return lapWay(ring, true); });

    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    var first = segmentStart(rings[0][0]);
    function moveTo(cmd, p, feed) { lines.push(cmd + ' X' + fixed(p.x, 5) + ' Y' + fixed(p.y, 5) + (feed || '')); }

    moveTo('G0', first);
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + slowPlungeStart);

    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + depthOfCut);
      rampIn(lines, rings[0], -currentDepth, -nextDepth, Infinity, feedRate, plungeFeedRate);
      for (var r = 0; r < rings.length; r++) {
        if (r > 0) moveTo('G1', segmentStart(rings[r][0]), ' F' + plungeFeedRate);
        emitSegmentLap(lines, rings[r], feedRate);
      }
      currentDepth = nextDepth;
      if (currentDepth < depth - 1e-6) {
        moveTo('G0', first);
      }
    }

    lines.push('G0 Z' + safeHeight);
  }

  // === TRAPEZOID ===========================================================
  //
  // A Rectangle whose Top Width differs from its Width: the front (bottom)
  // edge is Width long, the back (top) edge Top Width, Height apart, and
  // the top edge is centered over the bottom one or lined up with its left
  // or right end (Top Align). Its corners are about the center of its box,
  // in cut order front-left, front-right, back-right, back-left, so the
  // origin dots, Start Angle and patterns work as for a rectangle.
  //
  // A triangle (params.triangle: its base, left and right sides) is cut
  // the same way: the base is the front edge, the peak toward the back,
  // corners front-left, front-right, peak, about the center of its box.
  //
  // The tool path is the outline with each edge moved a bit radius out
  // (Outer) or in (Inner, Clearing) along its normal, so neighboring
  // edges meet again further along their corner's bisector. Corner Radius
  // rounds the part's corners: the arcs are about the corners of the part
  // shrunk by that radius, as on Polygon. It's capped where an edge of
  // that shrunk part would vanish (a short top edge, sharp corners).

  function isTrapezoid(params) {
    var t = Number(params.topWidth);
    return t > 0 && Math.abs(t - params.width) > 1e-9;
  }

  // Each side shorter than the other two together, so the sides meet.
  function isTriangle(params) {
    var t = params.triangle;
    if (!t || !(t.base > 0 && t.left > 0 && t.right > 0)) return false;
    var most = Math.max(t.base, t.left, t.right);
    return most < t.base + t.left + t.right - most - 1e-9;
  }
  function isSmoothKind(params) { return params.kind === 'ellipse' || params.kind === 'arch'; }
  function isConvexShape(params) {
    return isTriangle(params) || (isSmoothKind(params) && !convexShapeProblem(params)) || isTrapezoid(params);
  }
  // Why the numbers make no shape, or null.
  function convexShapeProblem(params) {
    if (params.triangle && !isTriangle(params)) return 'the sides don\'t make a triangle';
    if (params.kind === 'arch') {
      if (!(params.width > 0 && params.height > 0 && params.archRise > 0)) return 'the arch needs a width, a height and a rise';
      if (params.archRise > params.height + 1e-9) return 'the rise is more than the height';
      if (params.archStyle === 'pointed' && params.archRise < params.width / 2 - 1e-9) return 'a pointed top must rise at least half the width';
    }
    if (params.kind === 'ellipse' && !(params.width > 0 && params.height > 0)) return 'the ellipse needs a width and a height';
    return null;
  }

  // The three sides from what the Triangle was given (spec.by):
  //   sss     base, left, right: the sides
  //   sas     base, left and leftAngle, the angle between them
  //   asa     base, leftAngle and rightAngle, the angles at its ends
  //   height  base, height and peak: 'center', 'left' or 'right' (over
  //           that end of the base), or 'offset' (peakOffset from the
  //           base's left end; past either end for an obtuse triangle)
  // Angles in degrees. Null when the numbers don't make a triangle.
  function solveTriangle(spec) {
    var B = spec.base, rad = Math.PI / 180, L, R;
    if (!(B > 0)) return null;
    if (spec.by === 'sas') {
      var A = spec.leftAngle;
      if (!(spec.left > 0 && A > 0 && A < 180)) return null;
      L = spec.left;
      R = Math.sqrt(Math.max(0, B * B + L * L - 2 * B * L * Math.cos(A * rad)));
    } else if (spec.by === 'asa') {
      var a = spec.leftAngle, b = spec.rightAngle, c = 180 - a - b;
      if (!(a > 0 && b > 0 && c > 1e-9)) return null;
      L = B * Math.sin(b * rad) / Math.sin(c * rad);
      R = B * Math.sin(a * rad) / Math.sin(c * rad);
    } else if (spec.by === 'height') {
      var H = spec.height, peak = spec.peak || 'center';
      var x = peak === 'left' ? 0 : peak === 'right' ? B : peak === 'offset' ? Number(spec.peakOffset) : B / 2;
      if (!(H > 0) || !isFinite(x)) return null;
      L = Math.hypot(x, H);
      R = Math.hypot(B - x, H);
    } else {
      L = spec.left;
      R = spec.right;
    }
    var sides = { base: B, left: L, right: R };
    return isTriangle({ triangle: sides }) ? sides : null;
  }

  // A triangle's angles (degrees: at the base's left and right ends, and
  // at the peak), its height and how far along the base the peak is from
  // the left end.
  function triangleMeasures(t) {
    var B = t.base, L = t.left, R = t.right, deg = 180 / Math.PI;
    var x = (B * B + L * L - R * R) / (2 * B), h = Math.sqrt(Math.max(0, L * L - x * x));
    var left = Math.atan2(h, x) * deg, right = Math.atan2(h, B - x) * deg;
    return { leftAngle: left, rightAngle: right, topAngle: 180 - left - right, height: h, peakOffset: x };
  }

  function triangleVertices(params) {
    var t = params.triangle, m = triangleMeasures(t), B = t.base;
    var cx = (Math.min(0, m.peakOffset) + Math.max(B, m.peakOffset)) / 2, cy = m.height / 2;
    return [{ x: -cx, y: -cy }, { x: B - cx, y: -cy }, { x: m.peakOffset - cx, y: m.height - cy }];
  }
  function convexVertices(params) {
    if (params.kind === 'ellipse') return ellipseVertices(params);
    if (params.kind === 'arch') return archVertices(params);
    return isTriangle(params) ? triangleVertices(params) : trapezoidVertices(params);
  }

  // Curves on the same code: many short edges within tol of the curve,
  // the corners between them marked smooth (s), so a grown or rounded
  // outline joins them with a line rather than a tiny arc.
  function curvePoints(r, sweep) {
    var tol = isImperial ? 0.0004 : 0.01;
    var step = 2 * Math.acos(Math.max(-1, 1 - tol / Math.max(r, tol)));
    return Math.max(8, Math.min(360, Math.ceil(sweep / step)));
  }
  // Width x Height, from the front middle round CCW (a multiple of four
  // points, so the four ends of its axes are corners).
  function ellipseVertices(params) {
    var a = params.width / 2, b = params.height / 2, n = 4 * Math.ceil(curvePoints(Math.max(a, b), 2 * Math.PI) / 4), v = [];
    for (var i = 0; i < n; i++) {
      var t = -Math.PI / 2 + 2 * Math.PI * i / n;
      v.push({ x: a * Math.cos(t), y: b * Math.sin(t), s: true });
    }
    return v;
  }
  // A Width x Height arch: straight sides, then a top rising archRise:
  // half an ellipse (round), or two arcs meeting at a point (pointed,
  // with their centers on the line the curve springs from).
  function archVertices(params) {
    var a = params.width / 2, H = params.height, h = Math.min(params.archRise, H), yc = H / 2 - h;
    var v = [{ x: -a, y: -H / 2 }, { x: a, y: -H / 2 }], right = [], i, n;
    var sides = h < H - 1e-9;
    if (params.archStyle === 'pointed' && h > a + 1e-9) {
      var R = (a * a + h * h) / (2 * a), cx = a - R, apex = Math.atan2(h, -cx);
      n = curvePoints(R, apex);
      for (i = sides ? 0 : 1; i < n; i++) {
        var t = apex * i / n;
        right.push({ x: cx + R * Math.cos(t), y: yc + R * Math.sin(t), s: i > 0 || sides });
      }
      v = v.concat(right, [{ x: 0, y: yc + h }], right.slice().reverse().map(function(p) { return { x: -p.x, y: p.y, s: p.s }; }));
    } else {
      n = 2 * Math.ceil(curvePoints(Math.max(a, h), Math.PI) / 2);
      for (i = sides ? 0 : 1; i <= n - (sides ? 0 : 1); i++) {
        var u = Math.PI * i / n;
        v.push({ x: a * Math.cos(u), y: yc + h * Math.sin(u), s: i > 0 && i < n ? true : sides });
      }
    }
    return v;
  }
  // The points the preview's taps and corner:N origins use.
  function convexPicks(params) {
    var a = params.width / 2, H = params.height / 2;
    if (params.kind === 'ellipse') return [{ x: 0, y: -H }, { x: a, y: 0 }, { x: 0, y: H }, { x: -a, y: 0 }];
    if (params.kind === 'arch') {
      var yc = H - Math.min(params.archRise, params.height);
      return [{ x: -a, y: -H }, { x: a, y: -H }, { x: a, y: yc }, { x: 0, y: H }, { x: -a, y: yc }, { x: 0, y: -H }];
    }
    var v = convexVertices(params), k = v.length;
    return v.concat(v.map(function(p, i) {
      var w = v[(i + 1) % k];
      return { x: (p.x + w.x) / 2, y: (p.y + w.y) / 2 };
    }));
  }

  function trapezoidVertices(params) {
    var B = params.width, T = params.topWidth, h = params.height / 2;
    var half = Math.max(B, T) / 2, align = params.topAlign || 'center';
    var b0 = align === 'left' ? -half : align === 'right' ? half - B : -B / 2;
    var t0 = align === 'left' ? -half : align === 'right' ? half - T : -T / 2;
    return [{ x: b0, y: -h }, { x: b0 + B, y: -h }, { x: t0 + T, y: h }, { x: t0, y: h }];
  }

  // Outward unit normals of a CCW outline's edges (edge i runs from
  // vertex i to vertex i + 1).
  function edgeNormals(verts) {
    return verts.map(function(v, i) {
      var w = verts[(i + 1) % verts.length], len = Math.hypot(w.x - v.x, w.y - v.y);
      return v.s ? { x: (w.y - v.y) / len, y: -(w.x - v.x) / len, s: true } : { x: (w.y - v.y) / len, y: -(w.x - v.x) / len };
    });
  }

  // A convex CCW outline with every edge moved d outward (negative: in),
  // each corner tagged with the edge it starts (e). Moving out, edges meet
  // again further along each corner's bisector. Moving in, the outline is
  // clipped by each edge's line moved in, so an edge that runs out of
  // length (a short top edge) drops out and the rest go on shrinking.
  // Null once nothing is left.
  function offsetConvex(verts, d) {
    var n = edgeNormals(verts), k = verts.length;
    if (d >= 0) {
      return verts.map(function(v, i) {
        var a = n[(i + k - 1) % k], b = n[i], s = d / (1 + a.x * b.x + a.y * b.y);
        return { x: v.x + (a.x + b.x) * s, y: v.y + (a.y + b.y) * s, e: i };
      });
    }
    var poly = verts.map(function(v, i) { return { x: v.x, y: v.y, e: i }; });
    for (var i = 0; i < k && poly.length; i++) {
      var c = n[i].x * verts[i].x + n[i].y * verts[i].y + d, out = [];
      for (var j = 0; j < poly.length; j++) {
        var a = poly[j], b = poly[(j + 1) % poly.length];
        var da = n[i].x * a.x + n[i].y * a.y - c, db = n[i].x * b.x + n[i].y * b.y - c;
        if (da <= 0) out.push(a);
        if ((da <= 0) !== (db <= 0)) {
          var t = da / (da - db);
          out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, e: da <= 0 ? i : a.e });
        }
      }
      poly = out.filter(function(p, j) {
        var q = out[(j + 1) % out.length];
        return Math.hypot(q.x - p.x, q.y - p.y) > 1e-9;
      });
    }
    return poly.length >= 3 ? poly : null;
  }

  // How far in a convex outline can move: before any edge runs out of
  // length (whole: false; the most a corner radius can be while every
  // edge keeps a straight part), or before nothing is left (whole: true).
  function maxConvexInset(verts, whole) {
    var lo = 0, hi = 0, k = verts.length;
    verts.forEach(function(v) {
      verts.forEach(function(w) { hi = Math.max(hi, Math.hypot(w.x - v.x, w.y - v.y)); });
    });
    for (var i = 0; i < 60; i++) {
      var mid = (lo + hi) / 2, p = offsetConvex(verts, -mid);
      if (p && (whole || p.length === k)) lo = mid; else hi = mid;
    }
    return lo;
  }

  // The path round a convex outline (corners tagged with their edge, as
  // offsetConvex gives) with an arc of radius r about each corner (r 0:
  // sharp), CCW from the middle of its first edge. normals: the part's
  // edges' outward normals.
  function roundedConvexSegments(verts, r, normals) {
    var k = verts.length, segs = [];
    function off(i, e) { return { x: verts[i].x + r * normals[e].x, y: verts[i].y + r * normals[e].y }; }
    var a = off(0, verts[0].e), b = off(1, verts[0].e), mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    pushLine(segs, mid, b);
    for (var s = 1; s <= k; s++) {
      var i = s % k, e = verts[i].e, pe = verts[(i + k - 1) % k].e, p = normals[pe], q = normals[e];
      // A curve's corner (its edges still neighbors): a line across.
      if (r > 0 && q.s && pe === (e + normals.length - 1) % normals.length) {
        pushLine(segs, off(i, pe), off(i, e));
      } else if (r > 0) {
        var a0 = Math.atan2(p.y, p.x), turn = Math.acos(Math.max(-1, Math.min(1, p.x * q.x + p.y * q.y)));
        if (turn > 1e-12) segs.push({ type: 'arc', cx: verts[i].x, cy: verts[i].y, r: r, a0: a0, a1: a0 + turn, len: r * turn });
      }
      pushLine(segs, off(i, e), s === k ? mid : off((i + 1) % k, e));
    }
    return segs;
  }

  // The outline of the part grown by d (negative: shrunk) with corners of
  // radius cornerR on the part, or null when shrinking leaves nothing.
  // Grown, a sharp corner is rounded by d about its point, as the bit
  // goes round it (a miter would reach far out past an acute corner).
  function convexOutline(part, normals, d, cornerR) {
    if ((cornerR > 0 || d > 0) && cornerR + d > 1e-9) {
      var core = offsetConvex(part, -cornerR);
      return core && roundedConvexSegments(core, cornerR + d, normals);
    }
    var v = offsetConvex(part, d);
    return v && roundedConvexSegments(v, 0, normals);
  }

  // One copy, turned rot degrees and moved to (cx, cy): its corners, the
  // tool path (null when the bit doesn't fit inside) and the numbers the
  // clearing rings need.
  function computeTrapezoidGeom(params, cx, cy, rot) {
    var part = convexVertices(params).map(function(v) {
      var p = rotatePoint(0, 0, v.x, v.y, rot || 0);
      return { x: p.x + (cx || 0), y: p.y + (cy || 0), s: v.s };
    });
    var normals = edgeNormals(part);
    var toolRadius = params.bitDiameter / 2;
    var d = (params.cutType || 'inner') === 'outer' ? toolRadius : -toolRadius;
    // Only a clearing needs how far in the shape goes (a slow search on a
    // curve's many edges).
    var maxInset = params.cutType === 'clearing' ? maxConvexInset(part, true) : 0;
    // On a curve its short edges run out of length long before a corner
    // radius stops fitting (where the curve is tighter than the radius
    // it's rounded to it), so a curve's cap is how far in it goes at all.
    var cornerR = params.cornerRadius > 0
      ? Math.max(0, Math.min(params.cornerRadius, maxConvexInset(part, isSmoothKind(params)) * 0.9999)) : 0;
    // The sharpest corner sets how far apart clearing rings can be.
    var minAngle = Math.PI;
    for (var i = 0; i < normals.length; i++) {
      var p = normals[(i + normals.length - 1) % normals.length], q = normals[i];
      minAngle = Math.min(minAngle, Math.PI - Math.acos(Math.max(-1, Math.min(1, p.x * q.x + p.y * q.y))));
    }
    // Corner Relief needs every corner: with an edge run out of length
    // (a top edge shorter than about the bit), the merged corner's notch
    // would aim past the part.
    var inset = offsetConvex(part, d);
    return {
      part: part, normals: normals, toolRadius: toolRadius, cornerR: cornerR,
      rounded: cornerR > 0 && cornerR + d > 1e-9, maxInset: maxInset, minAngle: minAngle,
      // No Corner Relief on a curve: its every short edge would get one.
      allCorners: !!inset && inset.length === part.length && !isSmoothKind(params),
      segs: convexOutline(part, normals, d, cornerR)
    };
  }

  // A path (lines and arcs) turned rot degrees about 0, 0 and moved to
  // (cx, cy): a pattern's copies reuse one worked-out shape this way.
  function placeSegs(segs, cx, cy, rot) {
    var rad = (rot || 0) * Math.PI / 180;
    function at(x, y) { var q = rotatePoint(0, 0, x, y, rot || 0); return { x: q.x + cx, y: q.y + cy }; }
    return segs.map(function(sg) {
      if (sg.type === 'line') {
        var a = at(sg.x0, sg.y0), b = at(sg.x1, sg.y1);
        return Object.assign({}, sg, { x0: a.x, y0: a.y, x1: b.x, y1: b.y });
      }
      var c = at(sg.cx, sg.cy);
      return Object.assign({}, sg, { cx: c.x, cy: c.y, a0: sg.a0 + rad, a1: sg.a1 + rad });
    });
  }
  function placeConvexGeom(geom, cx, cy, rot) {
    return Object.assign({}, geom, {
      segs: geom.segs && placeSegs(geom.segs, cx, cy, rot),
      rings: geom.rings && geom.rings.map(function(ring) { return placeSegs(ring, cx, cy, rot); })
    });
  }

  // The part's box, about its center (as rectangleShapeBbox).
  function trapezoidShapeBbox(params) {
    if (isTriangle(params)) {
      // About its center, so the box reaches as far each way as its
      // furthest corner (the peak, when it leans past an end).
      var v = triangleVertices(params), hw = 0;
      v.forEach(function(p) { hw = Math.max(hw, Math.abs(p.x)); });
      return { minX: -hw, maxX: hw, minY: v[0].y, maxY: -v[0].y };
    }
    if (isSmoothKind(params)) return { minX: -params.width / 2, maxX: params.width / 2, minY: -params.height / 2, maxY: params.height / 2 };
    var W = Math.max(params.width, params.topWidth), H = params.height;
    return { minX: -W / 2, maxX: W / 2, minY: -H / 2, maxY: H / 2 };
  }
  // Corners in cut order, then the middles of the edges each one starts:
  // a trapezoid's front, right, back and left (corner:5-8, as
  // rectangleCorners), a triangle's base, right and left (corner:4-6).
  // An ellipse: the ends of its axes, front, right, back, left. An arch:
  // its front corners, the right and left of where the top springs
  // from, its top and its front's middle.
  function trapezoidCorners(params) {
    var picks = convexPicks(params);
    return function(rot) {
      return picks.map(function(c) { return rotatePoint(0, 0, c.x, c.y, rot); });
    };
  }

  // The header's size lines for a triangle: its sides, then its angles.
  function triangleSizeNotes(t, unitsLabel) {
    var m = triangleMeasures(t), n = function(v) { return parseFloat(v.toFixed(4)); };
    var a = function(v) { return parseFloat(v.toFixed(2)) + '°'; };
    return ['Sides: ' + n(t.base) + unitsLabel + ' base, ' + n(t.left) + unitsLabel + ' left, ' + n(t.right) + unitsLabel + ' right',
            'Angles: ' + a(m.leftAngle) + ' left, ' + a(m.rightAngle) + ' right, ' + a(m.topAngle) + ' top'];
  }

  function generateTrapezoidProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var clearing = (params.cutType || 'inner') === 'clearing';
    var tri = !!params.triangle;
    var name = tri ? 'Triangle' : params.kind === 'ellipse' ? 'Ellipse' : params.kind === 'arch' ? 'Arch' : 'Trapezoid';
    var problem = convexShapeProblem(params);
    // A curve has no corners to relieve.
    if (isSmoothKind(params)) params = Object.assign({}, params, { cornerRelief: 'none' });
    if (problem) {
      var bad = programHeader(params, { shapeLabel: name });
      bad.push(comment('WARNING: ' + problem + '; nothing to cut'));
      return bad.concat(programFooter(params)).join('\n');
    }
    var positions = withShapeTurn(computePatternPositions(params.pattern), params.startAngleDeg);
    var baseGeom = computeTrapezoidGeom(params);
    var stepoverPct = params.stepoverPct || 40;
    var step = params.bitDiameter * (stepoverPct / 100);
    var origin = resolveShapeOrigin(params, positions, trapezoidShapeBbox(params), trapezoidCorners(params));
    var typedR = Math.max(0, params.cornerRadius || 0);

    var extras = (tri ? triangleSizeNotes(params.triangle, unitsLabel)
      : isSmoothKind(params) ? ['Size: ' + params.width + unitsLabel + ' x ' + params.height + unitsLabel +
          (params.kind === 'arch' ? ', ' + (params.archStyle === 'pointed' ? 'pointed' : 'round') + ' top rising ' + params.archRise + unitsLabel : '') +
          (params.kind === 'ellipse' && Number(params.startAngleDeg) ? ', Start Angle: ' + Number(params.startAngleDeg) + '°' : '')]
      : [
      'Size: ' + params.width + unitsLabel + ' (bottom), ' + params.topWidth + unitsLabel + ' (top, ' +
        (params.topAlign || 'center') + ') x ' + params.height + unitsLabel]).concat([
      params.kind === 'ellipse' ? null : 'Corner Radius: ' + parseFloat(baseGeom.cornerR.toFixed(4)) + unitsLabel +
        (typedR > baseGeom.cornerR + 1e-6 ? ' (' + typedR + unitsLabel + ' typed; the most that fits)' : '') +
        bitCornerNote(params, unitsLabel) +
        (Number(params.startAngleDeg) ? ', Start Angle: ' + Number(params.startAngleDeg) + '°' : ''),
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel
    ]).filter(Boolean);
    if (clearing) {
      extras.push('Stepover: ' + stepoverPct + '% (' + step.toFixed(3) + unitsLabel + ')');
      if (!straightEntry(params)) extras.push('Entry: ramp along the innermost ring');
    }
    extras.push('Origin: ' + origin.label);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    var tabNotes = !clearing && baseGeom.segs ? tabHeaderNotes(params, baseGeom.segs, extras) : [];

    var lines = programHeader(params, {
      shapeLabel: name + (clearing ? ' (clearing)' : '') + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (!baseGeom.segs) {
      lines.push('(WARNING: shape smaller than tool diameter; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    if (clearing && step <= 0) {
      lines.push('(WARNING: stepover produced non-positive distance; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    if (clearing) baseGeom.rings = clearingRings(baseGeom, step);

    lines.push.apply(lines, tabNotes);
    lines.push.apply(lines, startupBlock(params));

    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + origin.shift.x;
      var my = pos.y + origin.shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      var geom = placeConvexGeom(baseGeom, mx, my, pos.rotDeg);
      if (clearing) emitOneTrapezoidClearing(lines, params, geom, step);
      else emitOneTrapezoid(lines, params, geom);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOneTrapezoid(lines, params, geom) {
    var depth = params.depth;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;
    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    var relief = !geom.rounded && geom.allCorners && cornerRelief(params);
    var lap = relief ? cornerReliefSegments(geom.segs, relief, geom.toolRadius, params.cornerRadius) : geom.segs;
    var start = segmentStart(lap[0]);

    lines.push('G0 X' + fixed(start.x, 5) + ' Y' + fixed(start.y, 5));
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + slowPlungeStart);

    var tabs = tabSettings(params);
    var intervals = tabs ? tabIntervals(lap, tabs, params.bitDiameter) : [];
    var tabTop = intervals.length ? depth - tabs.height : null;
    if (cutsClockwise(params)) {
      intervals = tabsWay(intervals, lap, true);
      lap = lapWay(lap, true);
    }

    var levels = depthLevels(depth, params.depthOfCut, tabTop);
    for (var l = 0; l < levels.length; l++) {
      if (tabTop != null && levels[l] > tabTop + 1e-6) {
        emitTabbedLap(lines, lap, intervals, -levels[l], -tabTop, feedRate, plungeFeedRate, l ? -levels[l - 1] : 0);
        continue;
      }
      rampIn(lines, lap, l ? -levels[l - 1] : 0, -levels[l], Infinity, feedRate, plungeFeedRate);
      emitSegmentLap(lines, lap, feedRate);
    }

    lines.push('G0 Z' + safeHeight);
  }

  // Rings a bit radius in from the part, then further in a stepover at a
  // time, to the last one a bit radius from where the shape would shrink
  // to nothing; cut from the inside out. Each ring keeps the part's
  // corner radius while it's bigger than its distance in. Rings are at
  // most a bit radius apart: where the shape narrows along its height the
  // inner rings stop short, and wider gaps would leave a ridge there.
  // The rings of a copy at 0, 0, unturned (placeConvexGeom moves them).
  function clearingRings(geom, step) {
    var r = geom.toolRadius;
    var ringStep = Math.min(step, r);
    var inmost = Math.max(r, geom.maxInset - r), insets = [r];
    while (insets[insets.length - 1] < inmost - 1e-9) {
      insets.push(Math.min(insets[insets.length - 1] + ringStep, inmost));
    }
    return insets.reverse().map(function(e) {
      return convexOutline(geom.part, geom.normals, -e, geom.cornerR);
    }).filter(function(ring) { return ring && ring.length; });
  }
  function emitOneTrapezoidClearing(lines, params, geom, step) {
    var depth = params.depth;
    var feedRate = params.feedRate;
    var plungeFeedRate = params.plungeFeedRate;
    var r = geom.toolRadius;
    var rings = geom.rings.slice();
    var relief = !geom.rounded && geom.allCorners && cornerRelief(params);
    if (relief) rings[rings.length - 1] = cornerReliefSegments(rings[rings.length - 1], relief, r, params.cornerRadius);
    if (cutsClockwise(params)) rings = rings.map(function(ring) { return lapWay(ring, true); });

    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    var first = segmentStart(rings[0][0]);
    function moveTo(cmd, p, feed) { lines.push(cmd + ' X' + fixed(p.x, 5) + ' Y' + fixed(p.y, 5) + (feed || '')); }

    moveTo('G0', first);
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + slowPlungeStart);

    var currentDepth = 0;
    while (currentDepth < depth - 1e-6) {
      var nextDepth = Math.min(depth, currentDepth + params.depthOfCut);
      rampIn(lines, rings[0], -currentDepth, -nextDepth, Infinity, feedRate, plungeFeedRate);
      for (var k = 0; k < rings.length; k++) {
        if (k > 0) moveTo('G1', segmentStart(rings[k][0]), ' F' + plungeFeedRate);
        emitSegmentLap(lines, rings[k], feedRate);
      }
      currentDepth = nextDepth;
      if (currentDepth < depth - 1e-6) moveTo('G0', first);
    }

    lines.push('G0 Z' + safeHeight);
  }

  // === STAR ================================================================
  //
  // A Polygon with points: sides points round diameter (across the
  // points), with corners between them on innerDiameter; the first point
  // straight up (to the back) at Start Angle 0. Not convex, so it has its
  // own offset: edges moved a bit radius out (Outer) or in (Inner),
  // meeting where their lines cross, except at a corner that turns away
  // from the bit's side, which the bit goes round on an arc. Inner and
  // Outer only: no clearing.

  function starVertices(params) {
    var n = Math.max(3, Math.min(12, Math.floor(params.sides || 5)));
    var R = (params.diameter || 0) / 2, r = (params.innerDiameter || 0) / 2, v = [];
    for (var i = 0; i < 2 * n; i++) {
      var t = Math.PI / 2 + ((params.startAngleDeg || 0) * Math.PI / 180) + Math.PI * i / n;
      var k = i % 2 ? r : R;
      v.push({ x: k * Math.cos(t), y: k * Math.sin(t) });
    }
    return v;
  }

  // The star's outline moved d out (negative: in), CCW from the middle
  // of its first edge, or null when an edge would run out of length (the
  // bit too big for the star).
  function starOutline(params, d) {
    var v = starVertices(params), k = v.length, n = edgeNormals(v);
    function line(i) { return n[i].x * v[i].x + n[i].y * v[i].y + d; }
    function meet(i, j) {
      var a = n[i], b = n[j], ca = line(i), cb = line(j), det = a.x * b.y - a.y * b.x;
      return { x: (ca * b.y - cb * a.y) / det, y: (a.x * cb - b.x * ca) / det };
    }
    // The bit goes round corner i (where edge i - 1 meets edge i) when it
    // turns away from the side it's on.
    var round = v.map(function(p, i) {
      var a = n[(i + k - 1) % k], b = n[i], left = a.x * b.y - a.y * b.x > 0;
      return d > 0 ? left : d < 0 && !left;
    });
    var starts = [], ends = [];
    for (var i = 0; i < k; i++) {
      var j = (i + 1) % k;
      starts.push(round[i] ? { x: v[i].x + d * n[i].x, y: v[i].y + d * n[i].y } : meet((i + k - 1) % k, i));
      ends.push(round[j] ? { x: v[j].x + d * n[i].x, y: v[j].y + d * n[i].y } : meet(i, j));
      var ex = v[j].x - v[i].x, ey = v[j].y - v[i].y;
      if ((ends[i].x - starts[i].x) * ex + (ends[i].y - starts[i].y) * ey <= 1e-9) return null;
    }
    var segs = [], mid = { x: (starts[0].x + ends[0].x) / 2, y: (starts[0].y + ends[0].y) / 2 };
    pushLine(segs, mid, ends[0]);
    for (var s = 1; s <= k; s++) {
      var c = s % k, p = n[(c + k - 1) % k], q = n[c];
      if (round[c] && Math.abs(d) > 1e-12) {
        var turn = Math.acos(Math.max(-1, Math.min(1, p.x * q.x + p.y * q.y)));
        var sign = d > 0 ? 1 : -1, a0 = Math.atan2(sign * p.y, sign * p.x);
        segs.push(arcSeg(v[c].x, v[c].y, Math.abs(d), a0, a0 + sign * turn, sign));
      }
      pushLine(segs, starts[c], s === k ? mid : ends[c]);
    }
    return segs;
  }

  function generateStarProgram(params) {
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var cutType = params.cutType === 'outer' ? 'outer' : 'inner';
    var r = params.bitDiameter / 2;
    var n = Math.max(3, Math.min(12, Math.floor(params.sides || 5)));
    var concentric = concentricPlan(params, 'star', concentricFits('star'));
    var placed = resolveShapeOrigin(params, positions, concentricBbox(polygonShapeBbox(params), concentric, 'polygon'), polygonCorners(params));
    var extras = [
      'Points: ' + n + ', Diameter: ' + params.diameter + unitsLabel + ' (points), ' + params.innerDiameter + unitsLabel + ' (inner corners)',
      'Start Angle: ' + (params.startAngleDeg || 0) + '°',
      'Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel,
      'Origin: ' + placed.label
    ];
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    extras.push.apply(extras, concentricNotes(params, concentric, unitsLabel));
    var valid = params.innerDiameter > 0 && params.innerDiameter < params.diameter;
    var base = valid ? starOutline(params, cutType === 'outer' ? r : -r) : null;
    var tabNotes = base ? tabHeaderNotes(params, base, extras) : [];
    var lines = programHeader(params, {
      shapeLabel: 'Star' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });
    if (!base) {
      lines.push(comment('WARNING: ' + (valid ? 'star too small for the bit' : 'the inner diameter must be less than the diameter') + '; nothing to cut'));
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    lines.push.apply(lines, tabNotes);
    lines.push.apply(lines, startupBlock(params));
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p], mx = pos.x + placed.shift.x, my = pos.y + placed.shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length + ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      concentric.list.forEach(function(ec) {
        if (concentric.list.length > 1) lines.push(concentricComment(ec, concentric));
        var segs = ec.k ? starOutline(ec.params, cutType === 'outer' ? r : -r) : base;
        emitOneTrapezoid(lines, ec.params, { segs: placeSegs(segs, mx + ec.dx, my + ec.dy, (pos.rotDeg || 0) + ec.turn), toolRadius: r, rounded: true, allCorners: false });
      });
    }
    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  // === CONCENTRIC COPIES =======================================================
  //
  // Copies of a shape stepping inside or outside it (params.concentric:
  // { enabled, copies, direction 'inside'|'outside', stepMode
  // 'distance'|'ratio', step: a length, or with ratio a percentage,
  // spacing 'offset'|'scale', shiftX, shiftY, turn }). Offset: the outline
  // moved `step` in or out per copy, so corners round outward and sharpen
  // inward; Scale: the same shape smaller or bigger about its center, its
  // size (a circle's or polygon's radius, a rectangle's half its longer
  // side) `step` less or more per copy. Ratio: each copy step% of the
  // last inside, or the last over step% outside. Each copy also moves by
  // shiftX, shiftY and turns by `turn` degrees more than the last.
  // A slot's size is half its length (an arc slot's: its outer radius);
  // offset widens or narrows it about the same centre line.
  // `shape`: 'circle', 'rectangle', 'polygon', 'star' or 'slot'.
  function concentricSize(params, shape) {
    if (shape === 'slot') {
      var c = slotCenterline(params);
      return c && c.type === 'arc' ? c.r + slotHalfWidth(params) : (params.length || 0) / 2;
    }
    if (shape === 'rectangle') return Math.max(params.width, params.height) / 2;
    if (shape === 'polygon' && params.radius != null) return params.radius;
    return (params.diameter || 0) / 2;
  }
  function scaledShape(params, shape, f) {
    if (!(f > 0) || !isFinite(f)) return null;
    var p = Object.assign({}, params, { concentric: null });
    if (shape === 'slot') {
      ['width', 'length', 'radius', 'chord', 'rise'].forEach(function(k) { if (params[k] != null) p[k] = params[k] * f; });
      return p;
    }
    if (shape === 'rectangle') {
      p.width = params.width * f; p.height = params.height * f; p.cornerRadius = (params.cornerRadius || 0) * f;
    } else {
      p.diameter = (params.diameter || 0) * f;
      if (params.radius != null) p.radius = params.radius * f;
      if (params.innerDiameter) p.innerDiameter = params.innerDiameter * f;
      if (params.cornerRadius) p.cornerRadius = params.cornerRadius * f;
      if (params.sizeValue) p.sizeValue = params.sizeValue * f;
    }
    return p;
  }
  // A star's (and a circle's) edges all sit as far from its center, so
  // moving them d out is scaling it about the center.
  function offsetShape(params, shape, d) {
    if (shape === 'slot') {
      var q = Object.assign({}, params, { concentric: null, width: (params.width || 0) + 2 * d });
      if ((params.slotType || 'straight') !== 'arc') q.length = (params.length || 0) + 2 * d;
      return q.width > 0 ? q : null;
    }
    if (shape === 'circle') return params.diameter + 2 * d > 0 ? Object.assign({}, params, { concentric: null, diameter: params.diameter + 2 * d }) : null;
    if (shape === 'star') {
      var v = starVertices(params), a = v[0], b = v[1], len = Math.hypot(b.x - a.x, b.y - a.y);
      var h = len > 0 ? Math.abs(a.x * b.y - a.y * b.x) / len : 0;
      return h > 0 ? scaledShape(params, shape, (h + d) / h) : null;
    }
    var p = Object.assign({}, params, { concentric: null });
    p.cornerRadius = Math.max(0, (params.cornerRadius || 0) + d);
    if (shape === 'rectangle') {
      p.width = params.width + 2 * d; p.height = params.height + 2 * d;
      return p.width > 0 && p.height > 0 ? p : null;
    }
    var n = Math.max(3, Math.min(12, Math.floor(params.sides || 6)));
    var R = params.radius != null ? params.radius : (params.diameter || 0) / 2;
    var R2 = (R * Math.cos(Math.PI / n) + d) / Math.cos(Math.PI / n);
    if (!(R2 > 0) || !(R > 0)) return null;
    p.radius = R2; p.diameter = 2 * R2;
    if (params.sizeValue) p.sizeValue = params.sizeValue * R2 / R;
    return p;
  }
  // The shape and its copies in cutting order, smallest first, each
  // { k, params, dx, dy, turn } (k 0: the shape itself), leaving out copies
  // too small to be the shape or too small for the bit (`fits`), and outside
  // ones bigger than a shape's size can be typed (a Ratio's soon are).
  var maxCopySize = isImperial ? 200 : 5000;
  function concentricAcross(params, shape) {
    var across = 2 * concentricSize(params, shape), c = shape === 'slot' && slotCenterline(params);
    return c && c.type === 'arc' ? Math.min(across, c.r * (c.a1 - c.a0) + (params.width || 0)) : across;
  }
  function concentricPlan(params, shape, fits) {
    var e = params.concentric, list = [{ k: 0, params: params, dx: 0, dy: 0, turn: 0 }], skipped = 0, tooBig = 0;
    if (!e || !e.enabled) return { list: list, skipped: 0, tooBig: 0 };
    var copies = Math.max(0, Math.min(50, Math.floor(e.copies || 0)));
    var sign = e.direction === 'outside' ? 1 : -1, step = Number(e.step) || 0, ratio = e.stepMode === 'ratio';
    if (!(step > 0) || (ratio && !(step < 100))) return { list: list, skipped: copies, tooBig: 0 };
    var size = concentricSize(params, shape);
    for (var k = 1; k <= copies; k++) {
      var p = ratio ? scaledShape(params, shape, Math.pow(step / 100, sign < 0 ? k : -k))
        : e.spacing === 'scale' ? scaledShape(params, shape, size > 0 ? (size + sign * k * step) / size : 0)
        : offsetShape(params, shape, sign * k * step);
      if (p && sign > 0 && concentricAcross(p, shape) > maxCopySize + 1e-6) { tooBig++; continue; }
      if (!p || (fits && !fits(p))) { skipped++; continue; }
      list.push({ k: k, params: p, dx: k * (Number(e.shiftX) || 0), dy: k * (Number(e.shiftY) || 0), turn: k * (Number(e.turn) || 0) });
    }
    return { list: sign < 0 ? list.reverse() : list, skipped: skipped, tooBig: tooBig };
  }
  function concentricFits(shape) {
    return function(p) {
      if (shape === 'circle') return computeCircleGeom(p).pathRadius > 0;
      if (shape === 'rectangle') { var g = computeRectangleGeom(p); return g.halfW > 0 && g.halfH > 0; }
      if (shape === 'polygon') return computePolygonGeom(p).pathRadius > 0;
      if (shape === 'slot') {
        var half = slotHalfWidth(p);
        return !slotProblem(p, slotCenterline(p), half) && (p.cutType === 'outer' || half - (p.bitDiameter || 0) / 2 > 1e-9);
      }
      return !!starOutline(p, (p.cutType === 'outer' ? 1 : -1) * p.bitDiameter / 2);
    };
  }
  // The shape's box grown to take in its concentric copies, so the origin is
  // a corner of all of them, as a pattern's is. With copies it's a box for
  // each pattern position (as Keyhole's), worked out at that position's turn
  // (pattern turn and the Rectangle's Start Angle): each copy is turned by its
  // own Turn on top of it, as the program cuts it, and moved along machine X/Y.
  function concentricBbox(bbox, plan, shape) {
    if (plan.list.length < 2) return bbox;
    return function(pos) {
      var rot = pos.rotDeg || 0, out = rotatedBbox(bbox, rot);
      plan.list.forEach(function(ec) {
        if (!ec.k) return;
        var q = ec.params;
        var b = shape === 'circle' ? rotatedBbox(circleShapeBbox(q), rot)
          : shape === 'rectangle' ? rotatedBbox(rectangleShapeBbox(q), rot + ec.turn)
          : rotatedBbox(polygonShapeBbox(Object.assign({}, q, { startAngleDeg: (Number(q.startAngleDeg) || 0) + ec.turn })), rot);
        out = { minX: Math.min(out.minX, b.minX + ec.dx), maxX: Math.max(out.maxX, b.maxX + ec.dx),
          minY: Math.min(out.minY, b.minY + ec.dy), maxY: Math.max(out.maxY, b.maxY + ec.dy) };
      });
      return out;
    };
  }
  // A shape's concentric copies as its origin and box see them.
  function concentricPlanFor(shape, params) {
    var sh = shape === 'polygon' && params.kind === 'star' ? 'star'
      : shape === 'rectangle' && (params.triangle || isSmoothKind(params) || isTrapezoid(params)) ? null
      : shape === 'slot' && (!/^(inner|outer)$/.test(params.cutType || 'inner') || slotIsGrid(params) ||
          (params.chamfer && params.chamfer.width > 0)) ? null : shape;
    return sh ? concentricPlan(params, sh, concentricFits(sh)) : { list: [{ k: 0, params: params, dx: 0, dy: 0, turn: 0 }], skipped: 0, tooBig: 0 };
  }
  // The program's lines about them.
  function concentricNotes(params, plan, unitsLabel) {
    var e = params.concentric;
    if (!e || !e.enabled || !(e.copies >= 1)) return [];
    var made = plan.list.length - 1, notes = [];
    notes.push('Concentric copies: ' + made + ' ' + (e.direction === 'outside' ? 'outside' : 'inside') + ', ' +
      (e.stepMode === 'ratio' ? 'each ' + r4(e.direction === 'outside' ? 10000 / e.step : e.step) + '% of the last' : r4(e.step) + unitsLabel + ' apart, ' + (e.spacing === 'scale' ? 'scaled' : 'offset')));
    var moves = [];
    if (Number(e.shiftX) || Number(e.shiftY)) moves.push('shift X' + r4(Number(e.shiftX) || 0) + ' Y' + r4(Number(e.shiftY) || 0));
    if (Number(e.turn)) moves.push('turn ' + r4(Number(e.turn)) + ' deg');
    if (moves.length) notes.push('Concentric copies step: ' + moves.join(', '));
    if (plan.skipped) notes.push('Concentric copies too small, left out: ' + plan.skipped);
    if (plan.tooBig) notes.push('Concentric copies over ' + maxCopySize + unitsLabel + ', left out: ' + plan.tooBig);
    return notes;
  }
  function r4(v) { return parseFloat(Number(v).toFixed(4)); }
  function concentricComment(ec, plan) {
    return '(' + (ec.k ? 'Concentric copy ' + ec.k : 'The shape') + ': cut ' + (plan.list.indexOf(ec) + 1) + ' of ' + plan.list.length + ')';
  }

  // === SLOT ================================================================
  //
  // A straight or arc (kidney) slot of a set width. Straight: overall Length
  // (end to end) at Angle. Arc: a centre line of Radius from Start Angle
  // through Sweep (CCW; negative = CW), or the same arc given as Chord and
  // Rise, bulging toward Angle. The outline is the centre line grown by half
  // the width, with half-circle ends. Cut types:
  //   center    one pass along the centre line; the slot is the bit's width
  //   inner     the outline, a bit radius inside (holding tabs allowed)
  //   clearing  rings from the centre line out to that outline
  //   outer     the outline, a bit radius outside: a slot-shaped part
  // Local coordinates: a straight slot is centred on (0, 0); an arc slot has
  // the arc's centre at (0, 0), so origin 'shape-center' is its pivot.

  // The centre line, normalised to run CCW: {type:'line', x0..y1, t} (t =
  // its direction, radians) or {type:'arc', r, a0, a1} (a1 > a0, radians),
  // or null when the numbers don't make a slot.
  function slotCenterline(params) {
    if ((params.slotType || 'straight') === 'arc') {
      var r, a0, sweep;
      if (params.arcMode === 'chord') {
        var c = params.chord || 0, h = params.rise || 0;
        if (!(c > 0 && h > 0)) return null;
        r = (c * c / 4 + h * h) / (2 * h);
        sweep = 4 * Math.atan(2 * h / c) * 180 / Math.PI;
        a0 = (params.bulgeAngleDeg != null ? params.bulgeAngleDeg : 90) - sweep / 2;
      } else {
        r = params.radius || 0;
        a0 = params.startAngleDeg || 0;
        sweep = params.sweepDeg || 0;
      }
      if (!(r > 0) || !sweep) return null;
      if (sweep < 0) { a0 += sweep; sweep = -sweep; }
      return { type: 'arc', r: r, a0: a0 * Math.PI / 180, a1: (a0 + sweep) * Math.PI / 180 };
    }
    var half = Math.max(0, (params.length || 0) - 2 * slotHalfWidth(params)) / 2;
    var t = (params.angleDeg || 0) * Math.PI / 180;
    return { type: 'line', t: t,
             x0: -half * Math.cos(t), y0: -half * Math.sin(t),
             x1: half * Math.cos(t), y1: half * Math.sin(t) };
  }

  // The centre line turned by rotDeg about the local origin and moved to
  // (cx, cy): line ends get x0..y1, an arc gets its centre cx, cy.
  function placeSlot(cl, cx, cy, rotDeg) {
    var rot = (rotDeg || 0) * Math.PI / 180, c = Math.cos(rot), s = Math.sin(rot);
    if (cl.type === 'line') {
      return { type: 'line', t: cl.t + rot,
               x0: cx + cl.x0 * c - cl.y0 * s, y0: cy + cl.x0 * s + cl.y0 * c,
               x1: cx + cl.x1 * c - cl.y1 * s, y1: cy + cl.x1 * s + cl.y1 * c };
    }
    return { type: 'arc', cx: cx, cy: cy, r: cl.r, a0: cl.a0 + rot, a1: cl.a1 + rot };
  }

  function arcSeg(cx, cy, r, a0, a1, dir) {
    var seg = { type: 'arc', cx: cx, cy: cy, r: r, a0: a0, a1: a1, len: r * Math.abs(a1 - a0) };
    if (dir === -1) seg.dir = -1;
    return seg;
  }

  // Closed outline at half-width d (> 0) around a placed centre line, CCW.
  // Straight: from the middle of one long side. Arc: from the start of the
  // outer arc; the inner arc runs back clockwise (dir -1, G2).
  function slotOutline(pc, d) {
    var segs = [];
    if (pc.type === 'line') {
      var nx = -Math.sin(pc.t), ny = Math.cos(pc.t);
      var mx = (pc.x0 + pc.x1) / 2, my = (pc.y0 + pc.y1) / 2;
      var p = function(x, y, k) { return { x: x + k * nx, y: y + k * ny }; };
      pushLine(segs, p(mx, my, -d), p(pc.x1, pc.y1, -d));
      segs.push(arcSeg(pc.x1, pc.y1, d, pc.t - Math.PI / 2, pc.t + Math.PI / 2));
      pushLine(segs, p(pc.x1, pc.y1, d), p(pc.x0, pc.y0, d));
      segs.push(arcSeg(pc.x0, pc.y0, d, pc.t + Math.PI / 2, pc.t + 3 * Math.PI / 2));
      pushLine(segs, p(pc.x0, pc.y0, -d), p(mx, my, -d));
      return segs;
    }
    var e0 = { x: pc.cx + pc.r * Math.cos(pc.a0), y: pc.cy + pc.r * Math.sin(pc.a0) };
    var e1 = { x: pc.cx + pc.r * Math.cos(pc.a1), y: pc.cy + pc.r * Math.sin(pc.a1) };
    segs.push(arcSeg(pc.cx, pc.cy, pc.r + d, pc.a0, pc.a1));
    segs.push(arcSeg(e1.x, e1.y, d, pc.a1, pc.a1 + Math.PI));
    if (pc.r - d > 1e-9) segs.push(arcSeg(pc.cx, pc.cy, pc.r - d, pc.a1, pc.a0, -1));
    segs.push(arcSeg(e0.x, e0.y, d, pc.a0 + Math.PI, pc.a0 + 2 * Math.PI));
    return segs;
  }

  // The centre line out and back as one path (the innermost clearing ring,
  // and the pass for a centre-line cut): straight from its middle, arc from
  // its start. Empty for a zero-length straight slot (a round hole).
  function slotCenterLoop(pc) {
    var segs = [];
    if (pc.type === 'line') {
      var m = { x: (pc.x0 + pc.x1) / 2, y: (pc.y0 + pc.y1) / 2 };
      pushLine(segs, m, { x: pc.x1, y: pc.y1 });
      pushLine(segs, { x: pc.x1, y: pc.y1 }, { x: pc.x0, y: pc.y0 });
      pushLine(segs, { x: pc.x0, y: pc.y0 }, m);
      return segs;
    }
    segs.push(arcSeg(pc.cx, pc.cy, pc.r, pc.a0, pc.a1));
    segs.push(arcSeg(pc.cx, pc.cy, pc.r, pc.a1, pc.a0, -1));
    return segs;
  }

  // The centre line one way, for alternate passes of a centre-line cut.
  function slotCenterPass(pc, backward) {
    var segs = [];
    if (pc.type === 'line') {
      if (backward) pushLine(segs, { x: pc.x1, y: pc.y1 }, { x: pc.x0, y: pc.y0 });
      else pushLine(segs, { x: pc.x0, y: pc.y0 }, { x: pc.x1, y: pc.y1 });
      return segs;
    }
    segs.push(backward ? arcSeg(pc.cx, pc.cy, pc.r, pc.a1, pc.a0, -1) : arcSeg(pc.cx, pc.cy, pc.r, pc.a0, pc.a1));
    return segs;
  }

  // Bounding box of a segment path, arcs included exactly.
  function segmentsBbox(segs) {
    var b = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    function add(x, y) {
      if (x < b.minX) b.minX = x; if (x > b.maxX) b.maxX = x;
      if (y < b.minY) b.minY = y; if (y > b.maxY) b.maxY = y;
    }
    segs.forEach(function(s) {
      if (s.type === 'line') { add(s.x0, s.y0); add(s.x1, s.y1); return; }
      var lo = Math.min(s.a0, s.a1), hi = Math.max(s.a0, s.a1);
      add(s.cx + s.r * Math.cos(lo), s.cy + s.r * Math.sin(lo));
      add(s.cx + s.r * Math.cos(hi), s.cy + s.r * Math.sin(hi));
      for (var k = Math.ceil(lo / (Math.PI / 2)); k * Math.PI / 2 <= hi; k++) {
        add(s.cx + s.r * Math.cos(k * Math.PI / 2), s.cy + s.r * Math.sin(k * Math.PI / 2));
      }
    });
    return b;
  }

  // Why the numbers don't make a slot, or null when they do.
  function slotProblem(params, cl, half) {
    if (!cl) return 'the slot\'s size or angles are missing or zero';
    if (!(half > 0)) return 'the slot width must be more than 0';
    if (cl.type === 'line' && params.cutType === 'center' && !(Math.hypot(cl.x1 - cl.x0, cl.y1 - cl.y0) > 1e-9)) {
      return 'the slot is no longer than the bit is wide: make Length more, or use a Drill hole';
    }
    if (cl.type === 'arc') {
      if (half >= cl.r) return 'the slot is as wide as its radius or wider, so its inner edge would cross the centre';
      // An outer cut runs a bit radius outside the slot, so its inner arc
      // is that much tighter; at or past the centre the ends don't join and
      // the controller rejects the arcs.
      if (params.cutType === 'outer' && half + (params.bitDiameter || 0) / 2 >= cl.r) {
        return 'with the Outer cut the bit\'s path is as wide as its radius or wider, so its inner edge would cross the centre: make the radius bigger, or the slot or bit narrower';
      }
      var gap = 2 * Math.PI - (cl.a1 - cl.a0);
      // An outer cut's ends run a bit radius outside the slot's, so when
      // they face each other across a gap under 180° they meet sooner and
      // the bit would cut into the part's ends.
      var endReach = half + (params.cutType === 'outer' && gap < Math.PI ? (params.bitDiameter || 0) / 2 : 0);
      if (gap <= 0 || 2 * cl.r * Math.sin(gap / 2) < 2 * endReach) return 'the slot\'s ends would overlap: the sweep is too close to a full circle for this width' + (endReach > half ? ' and bit' : '');
    }
    return null;
  }

  // The slot's box (per copy) and its tappable points (the two end
  // centres) for resolveShapeOrigin. A centre-line cut is the bit's width.
  function slotHalfWidth(params) {
    return ((params.cutType || 'inner') === 'center' ? (params.bitDiameter || 0) : (params.width || 0)) / 2;
  }
  // A Grid of straight slots: each line spans the grid.
  function slotIsGrid(params) {
    return (params.slotType || 'straight') !== 'arc' && !!(params.pattern && params.pattern.enabled && params.pattern.style === 'grid');
  }
  function slotOriginParts(params, cl) {
    var half = slotHalfWidth(params), plan = concentricPlanFor('slot', params);
    return {
      // The slot and its concentric copies, each moved and turned.
      bbox: function(pos) {
        var b = null;
        plan.list.forEach(function(ec) {
          var e = segmentsBbox(slotOutline(placeSlot(ec.k ? slotCenterline(ec.params) : cl, ec.dx, ec.dy, (pos.rotDeg || 0) + ec.turn), ec.k ? slotHalfWidth(ec.params) : half));
          b = !b ? e : { minX: Math.min(b.minX, e.minX), maxX: Math.max(b.maxX, e.maxX), minY: Math.min(b.minY, e.minY), maxY: Math.max(b.maxY, e.maxY) };
        });
        return b;
      },
      corners: function(rot) {
        var pc = placeSlot(cl, 0, 0, rot);
        if (pc.type !== 'line') {
          return [{ x: pc.r * Math.cos(pc.a0), y: pc.r * Math.sin(pc.a0) }, { x: pc.r * Math.cos(pc.a1), y: pc.r * Math.sin(pc.a1) }];
        }
        // Straight: the end centres (1, 2), then where the long sides meet the
        // round ends (3 start-right, 4 end-right, 5 end-left, 6 start-left, seen
        // along the Angle) and the middles of the long sides (7 right, 8 left),
        // so an edge of the cut can be X0 Y0 at any angle.
        var nx = -Math.sin(pc.t) * half, ny = Math.cos(pc.t) * half;
        var mx = (pc.x0 + pc.x1) / 2, my = (pc.y0 + pc.y1) / 2;
        return [{ x: pc.x0, y: pc.y0 }, { x: pc.x1, y: pc.y1 },
                { x: pc.x0 - nx, y: pc.y0 - ny }, { x: pc.x1 - nx, y: pc.y1 - ny },
                { x: pc.x1 + nx, y: pc.y1 + ny }, { x: pc.x0 + nx, y: pc.y0 + ny },
                { x: mx - nx, y: my - ny }, { x: mx + nx, y: my + ny }];
      }
    };
  }

  function generateSlotProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) return generateSlotChamferProgram(params);
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var cutType = params.cutType || 'inner';
    var tr = (params.bitDiameter || 0) / 2;
    var half = slotHalfWidth(params), width = half * 2;
    var cl = slotCenterline(params);
    var isArc = (params.slotType || 'straight') === 'arc';
    // Grid: each line is a straight slot as long as the span its copy
    // carries (centre line from the first line to the last), so the Slot's
    // own Length and Angle don't apply.
    var isGrid = !isArc && !!(params.pattern && params.pattern.enabled && params.pattern.style === 'grid');
    var lineParams = function(pos) {
      return Object.assign({}, params, { slotType: 'straight', length: (pos.span || 0) + width, angleDeg: 0 });
    };
    var clFor = function(pos) { return isGrid ? slotCenterline(lineParams(pos)) : cl; };
    var deg = function(rad) { return parseFloat((rad * 180 / Math.PI).toFixed(3)); };
    var size = isArc
      ? (params.arcMode === 'chord'
          ? 'Slot: arc, chord ' + params.chord + unitsLabel + ', rise ' + params.rise + unitsLabel + ', bulging toward ' + (params.bulgeAngleDeg != null ? params.bulgeAngleDeg : 90) + '°'
          : 'Slot: arc, radius ' + params.radius + unitsLabel + ', start ' + (params.startAngleDeg || 0) + '°, sweep ' + (params.sweepDeg || 0) + '°')
      : isGrid ? 'Slot: straight grid lines, each spanning the grid'
      : 'Slot: straight, length ' + params.length + unitsLabel + ', angle ' + (params.angleDeg || 0) + '°';
    var extras = [size];
    if (isArc && cl && params.arcMode === 'chord') {
      extras.push('Arc: radius ' + parseFloat(cl.r.toFixed(4)) + unitsLabel + ', from ' + deg(cl.a0) + '° to ' + deg(cl.a1) + '°');
    }
    extras.push('Width: ' + (cutType === 'center' ? width + unitsLabel + ' (the bit)' : params.width + unitsLabel) +
                ', Cut: ' + ({ center: 'centre line', inner: 'inner (perimeter)', clearing: 'inner (clearing)', outer: 'outer (part)' }[cutType] || cutType));
    extras.push('Depth: ' + params.depth + unitsLabel + ', Step: ' + params.depthOfCut + unitsLabel);
    var problem = isGrid ? slotProblem(lineParams(positions[0]), clFor(positions[0]), half) : slotProblem(params, cl, half);
    var op = problem ? null : !isGrid ? slotOriginParts(params, cl) : {
      bbox: function(pos) { return slotOriginParts(lineParams(pos), clFor(pos)).bbox(pos); },
      corners: slotOriginParts(lineParams(positions[0]), clFor(positions[0])).corners
    };
    if (op) extras.push('Origin: ' + resolveShapeOrigin(params, positions, op.bbox, op.corners).label);
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));
    var concentric = concentricPlanFor('slot', params);
    // Not with Center, Pocket, a Grid or a chamfer (concentricPlanFor).
    if (concentric.list.length > 1 || concentric.skipped || concentric.tooBig) extras.push.apply(extras, concentricNotes(params, concentric, unitsLabel));
    // Holding tabs (inner / outer only), noted like the other shapes and
    // checked on the first copy's outline.
    var tabNotes = !problem && (cutType === 'outer' || (cutType === 'inner' && half - tr > 1e-9))
      ? tabHeaderNotes(params, slotOutline(placeSlot(clFor(positions[0]), 0, 0, positions[0].rotDeg), cutType === 'outer' ? half + tr : half - tr), extras)
      : [];
    var lines = programHeader(params, {
      shapeLabel: 'Slot' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });
    if (!problem && (cutType === 'inner' || cutType === 'clearing') && half - tr <= 1e-9) {
      problem = 'the slot is no wider than the bit; use the Centre line cut type';
    }
    if (problem) {
      lines.push(comment('WARNING: ' + problem + '; nothing to cut'));
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }
    var shift = resolveShapeOrigin(params, positions, op.bbox, op.corners).shift;
    lines.push.apply(lines, tabNotes);
    lines.push.apply(lines, startupBlock(params));
    // Grid center lines go back and forth: each starts at the end nearer
    // where the last one finished (an odd number of passes ends at the far
    // end), so the hop between lines is short instead of back across.
    var serpentine = isGrid && cutType === 'center';
    var passCount = serpentine ? depthLevels(params.depth, params.depthOfCut, null).length : 0;
    var here = null;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x, my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      if (concentric.list.length > 1) {
        concentric.list.forEach(function(ec) {
          lines.push(concentricComment(ec, concentric));
          var pk = placeSlot(ec.k ? slotCenterline(ec.params) : cl, mx + ec.dx, my + ec.dy, (pos.rotDeg || 0) + ec.turn);
          emitOneSlot(lines, ec.params, pk, cutType, ec.k ? slotHalfWidth(ec.params) : half, tr);
        });
        continue;
      }
      var pc = placeSlot(clFor(pos), mx, my, pos.rotDeg);
      if (serpentine && here && Math.hypot(pc.x1 - here.x, pc.y1 - here.y) < Math.hypot(pc.x0 - here.x, pc.y0 - here.y) - 1e-9) {
        pc = { type: 'line', t: pc.t + Math.PI, x0: pc.x1, y0: pc.y1, x1: pc.x0, y1: pc.y0 };
      }
      emitOneSlot(lines, params, pc, cutType, half, tr);
      if (serpentine) here = passCount % 2 ? { x: pc.x1, y: pc.y1 } : { x: pc.x0, y: pc.y0 };
    }
    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOneSlot(lines, params, pc, cutType, half, tr) {
    var depth = params.depth, feed = params.feedRate, plunge = params.plungeFeedRate;
    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    function moveTo(cmd, pt, feedSuffix) { lines.push(cmd + ' X' + fixed(pt.x, 5) + ' Y' + fixed(pt.y, 5) + (feedSuffix || '')); }
    function approach(pt) {
      moveTo('G0', pt);
      lines.push('G0 Z' + safeHeight);
      lines.push('G0 Z' + slowPlungeStart);
    }
    var mid = pc.type === 'line' ? { x: (pc.x0 + pc.x1) / 2, y: (pc.y0 + pc.y1) / 2 } : null;

    if (cutType === 'center') {
      // Back and forth along the centre line, one pass per depth step.
      var fwd = slotCenterPass(pc, false), back = slotCenterPass(pc, true);
      var levelsC = depthLevels(depth, params.depthOfCut, null);
      approach(fwd.length ? segmentStart(fwd[0]) : mid);
      for (var i = 0; i < levelsC.length; i++) {
        rampIn(lines, i % 2 ? back : fwd, i ? -levelsC[i - 1] : 0, -levelsC[i], Infinity, feed, plunge);
        emitSegmentLap(lines, i % 2 ? back : fwd, feed);
      }
      lines.push('G0 Z' + safeHeight);
      return;
    }

    if (cutType === 'clearing') {
      // Rings from the centre line out to the outline, a stepover apart.
      var step = (params.bitDiameter || 0) * ((params.stepoverPct || 40) / 100);
      var outer = half - tr, ds = [];
      for (var d = outer; d > 1e-9; d -= step) ds.push(d);
      ds.reverse();
      var rings = [slotCenterLoop(pc)].concat(ds.map(function(dd) { return slotOutline(pc, dd); }))
        .filter(function(r) { return r.length; });
      if (cutsClockwise(params, 'clearing')) rings = rings.map(function(ring) { return lapWay(ring, true); });
      var first = rings.length ? segmentStart(rings[0][0]) : mid;
      var levelsR = depthLevels(depth, params.depthOfCut, null);
      approach(first);
      for (var l = 0; l < levelsR.length; l++) {
        rampIn(lines, rings[0] || [], l ? -levelsR[l - 1] : 0, -levelsR[l], Infinity, feed, plunge);
        for (var r = 0; r < rings.length; r++) {
          if (r > 0) moveTo('G1', segmentStart(rings[r][0]), ' F' + feed);
          emitSegmentLap(lines, rings[r], feed);
        }
        if (l < levelsR.length - 1) {
          lines.push('G0 Z' + safeHeight);
          moveTo('G0', first);
          lines.push('G0 Z' + slowPlungeStart);
        }
      }
      lines.push('G0 Z' + safeHeight);
      return;
    }

    // inner / outer: the closed outline, with holding tabs if set.
    var segs = slotOutline(pc, cutType === 'outer' ? half + tr : half - tr);
    var tabs = tabSettings(params);
    var intervals = tabs ? tabIntervals(segs, tabs, params.bitDiameter) : [];
    var tabTop = intervals.length ? depth - tabs.height : null;
    if (cutsClockwise(params, cutType)) {
      intervals = tabsWay(intervals, segs, true);
      segs = lapWay(segs, true);
    }
    var levels = depthLevels(depth, params.depthOfCut, tabTop);
    approach(segmentStart(segs[0]));
    for (var k = 0; k < levels.length; k++) {
      if (tabTop != null && levels[k] > tabTop + 1e-6) {
        emitTabbedLap(lines, segs, intervals, -levels[k], -tabTop, feed, plunge, k ? -levels[k - 1] : 0);
        continue;
      }
      rampIn(lines, segs, k ? -levels[k - 1] : 0, -levels[k], Infinity, feed, plunge);
      emitSegmentLap(lines, segs, feed);
    }
    lines.push('G0 Z' + safeHeight);
  }

  // === KEYHOLE ============================================================
  //
  // Hanging slot cut with a keyhole / T-slot bit. The head is wider than
  // the neck, so the bit can only enter and leave the wood through the
  // plunge hole: plunge straight down to full depth, cut forward along
  // the slot, retrace back to the hole, and only then retract. There is
  // no Depth of Cut — a shallower slot pass would cut the narrow neck
  // slot out to the full head width.
  //
  // X0 Y0 is the plunge-hole center (of the first instance when a
  // pattern is on), so there's no origin picker / anchor shift. The slot
  // runs slotLength from the hole at startAngleDeg (CCW from +X); a
  // pattern's per-instance rotDeg turns the slot with it.
  // Footprint of one keyhole relative to its plunge hole: the head
  // (bitDiameter) swept from the hole to the slot end at angleDeg.
  function keyholeBbox(params, angleDeg) {
    var R = (params.bitDiameter || 0) / 2;
    var a = angleDeg * Math.PI / 180;
    var ex = (params.slotLength || 0) * Math.cos(a), ey = (params.slotLength || 0) * Math.sin(a);
    return { minX: Math.min(0, ex) - R, maxX: Math.max(0, ex) + R,
             minY: Math.min(0, ey) - R, maxY: Math.max(0, ey) + R };
  }

  function resolveKeyholeOrigin(params, positions) {
    var startDeg = params.startAngleDeg || 0;
    return resolveShapeOrigin(params, positions, function(pos) {
      return keyholeBbox(params, startDeg + (pos.rotDeg || 0));
    }, keyholeCorners(params));
  }

  // Origin 'hole' (the default) puts the first plunge hole at X0 Y0.
  // Any other origin is a point of the bounding box of every keyhole's
  // footprint, as with the other shapes.
  function generateKeyholeProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) return generateKeyholeChamferProgram(params);
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var slotLength = params.slotLength || 0;
    var startDeg = params.startAngleDeg || 0;
    var origin = params.origin || 'hole';

    var extras = [
      'Slot Length: ' + slotLength + unitsLabel + ', Slot Angle: ' + startDeg + '°',
      'Depth: ' + params.depth + unitsLabel,
      'Origin: ' + (origin === 'hole' ? 'plunge hole center' : resolveKeyholeOrigin(params, positions).label),
      'Entry: single plunge, retrace to hole before retract'
    ];
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));

    var lines = programHeader(params, {
      shapeLabel: 'Keyhole' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (!(slotLength > 0) || !(params.depth > 0)) {
      lines.push('(WARNING: slot length and depth must be greater than 0; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var shift = origin === 'hole' ? { x: 0, y: 0 } : resolveKeyholeOrigin(params, positions).shift;
    for (var p = 0; p < positions.length; p++) {
      var pos = positions[p];
      var mx = pos.x + shift.x;
      var my = pos.y + shift.y;
      if (positions.length > 1) {
        var rotStr = pos.rotDeg ? (' rot=' + pos.rotDeg.toFixed(3) + '°') : '';
        lines.push('(Instance ' + (p + 1) + '/' + positions.length +
                   ' at X' + mx.toFixed(3) + ' Y' + my.toFixed(3) + rotStr + ')');
      }
      emitOneKeyhole(lines, params, mx, my, startDeg + (pos.rotDeg || 0));
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOneKeyhole(lines, params, cx, cy, angleDeg) {
    var end = rotatePoint(cx, cy, cx + params.slotLength, cy, angleDeg);
    var safeHeight = safeHopDelta.toFixed(3);
    var slowPlungeStart = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    var hole = 'X' + cx.toFixed(xyDp) + ' Y' + cy.toFixed(xyDp);

    lines.push('G0 ' + hole);
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + slowPlungeStart);
    lines.push('G1 Z' + (-params.depth).toFixed(3) + ' F' + params.plungeFeedRate);
    lines.push('G1 X' + end.x.toFixed(xyDp) + ' Y' + end.y.toFixed(xyDp) + ' F' + params.feedRate);
    lines.push('G1 ' + hole + ' ; Retrace to plunge hole');
    lines.push('G0 Z' + safeHeight);
  }

  // === DRILL ==============================================================
  //
  // Point holes at each pattern position, hole diameter = bit diameter.
  // Origin works as on Circle: a point of the bounding box of all the
  // holes (center by default, which for one hole is the hole itself).
  //
  // Pecking uses explicit moves, not G81/G83 canned cycles: plain grbl
  // doesn't support those, and explicit moves show in the visualizer.
  //   clear: after each peck, rapid out to the 2mm clearance to clear
  //          chips, then rapid back to 0.5mm above the bottom.
  //   break: after each peck, back off 0.5mm to snap the chip.
  // An optional dwell at the bottom cleans up the hole floor.
  function generateDrillProgram(params) {
    if (params.chamfer && params.chamfer.width > 0) return generateDrillChamferProgram(params);
    var unitsLabel = isImperial ? 'inch' : 'mm';
    var positions = computePatternPositions(params.pattern);
    var peck = params.peckDepth > 0 && params.peckDepth < params.depth ? params.peckDepth : 0;
    var mode = params.peckMode === 'break' ? 'break' : 'clear';

    var origin = resolveDrillOrigin(params.origin, params.pattern, positions, params.bitDiameter, params.inset);

    var extras = [
      'Depth: ' + params.depth + unitsLabel,
      'Peck: ' + (peck ? peck + unitsLabel + ', ' + (mode === 'break' ? 'short retract' : 'full retract') : 'none'),
      'Origin: ' + origin.label
    ];
    if (params.dwell > 0) extras.push('Dwell: ' + params.dwell + 's');
    if (positions.length > 1) extras.push('Pattern: ' + patternDescription(params.pattern));

    var lines = programHeader(params, {
      shapeLabel: 'Drill' + (positions.length > 1 ? ' × ' + positions.length : ''),
      extraComments: extras
    });

    if (!(params.depth > 0)) {
      lines.push('(WARNING: depth must be greater than 0; nothing to cut)');
      lines.push.apply(lines, programFooter(params));
      return lines.join('\n');
    }

    lines.push.apply(lines, startupBlock(params));

    var shift = origin.shift;
    for (var p = 0; p < positions.length; p++) {
      var mx = positions[p].x + shift.x;
      var my = positions[p].y + shift.y;
      if (positions.length > 1) {
        lines.push('(Hole ' + (p + 1) + '/' + positions.length +
                   ' at X' + fixed(mx, 3) + ' Y' + fixed(my, 3) + ')');
      }
      emitOneHole(lines, params, mx, my, peck, mode);
    }

    lines.push('');
    lines.push.apply(lines, programFooter(params));
    return lines.join('\n');
  }

  function emitOneHole(lines, params, x, y, peck, mode) {
    var safeHeight = safeHopDelta.toFixed(3);
    var clearance = (isImperial ? (2 * 0.0393701) : 2).toFixed(3);
    var backoff = isImperial ? 0.5 * 0.0393701 : 0.5;
    var depth = params.depth;

    lines.push('G0 X' + fixed(x, xyDp) + ' Y' + fixed(y, xyDp));
    lines.push('G0 Z' + safeHeight);
    lines.push('G0 Z' + clearance);

    var d = 0;
    while (d < depth - 1e-6) {
      var next = peck ? Math.min(depth, d + peck) : depth;
      lines.push('G1 Z' + (-next).toFixed(3) + ' F' + params.plungeFeedRate);
      if (next < depth - 1e-6) {
        if (mode === 'clear') lines.push('G0 Z' + clearance + ' ; Clear chips');
        lines.push('G0 Z' + (backoff - next).toFixed(3) + (mode === 'break' ? ' ; Break chip' : ''));
      }
      d = next;
    }
    if (params.dwell > 0) lines.push('G4 P' + params.dwell + ' ; Dwell');
    lines.push('G0 Z' + safeHeight);
  }

  // === MERGE ===============================================================
  // Saved programs as one, cut in the order given ([{ name, gcode }]). Each
  // keeps its own header, units, tool change and spindle start; only the
  // end of the last ends the program. A tool change to the tool already in
  // the spindle is left out, and so are the settings blocks Load reads: a
  // merge has none of its own. A program with no tool change of its own,
  // after one that changed tools, starts with M0: on its own it would only
  // have run once its bit was in, so the operator gets to check it first.
  function mergePrograms(parts) {
    var label = function(text) {
      var t = String(text).replace(/[^\x20-\x7e]|[!?~]/g, '_');
      return comment(t.length > 68 ? t.slice(0, 65) + '...' : t);
    };
    var END = /M0*(2|30)(?![0-9.])/;
    var out = [label('QuickCut merge: ' + parts.length + ' programs, cut in this order')];
    parts.forEach(function(p, i) { out.push(label((i + 1) + '. ' + p.name)); });
    var tool = null, changed = false;
    parts.forEach(function(p, i) {
      var lines = [], hasM6 = false;
      String(p.gcode).split(/\r?\n/).forEach(function(line) {
        var t = line.trim();
        if (t === '%' || t === '(QuickCut settings - used by Load)' || /^\(QC1 /.test(t)) return;
        // The words alone, as the controller reads them: no comments or spaces.
        var code = t.replace(/\([^)]*\)/g, '').replace(/;.*$/, '').replace(/\s+/g, '').toUpperCase();
        if (END.test(code)) {
          var rest = code.replace(new RegExp(END.source, 'g'), '');
          if (!/[A-Z][-+.\d]/.test(rest)) return;
          line = rest;
        }
        if (/M0*6(?![0-9.])/.test(code)) {
          hasM6 = true;
          var m = /T0*(\d+)/.exec(code);
          // T on a line of its own before M6: the tool isn't known here.
          if (!m) tool = null;
          else if (m[1] === tool) return;
          else tool = m[1];
        }
        lines.push(line);
      });
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      out.push('', label('Program ' + (i + 1) + ' of ' + parts.length + ': ' + p.name));
      if (!hasM6 && changed) out.push('M0 ; No tool change of its own: check the bit, then resume');
      if (hasM6) changed = true;
      out.push.apply(out, lines);
    });
    out.push('', 'M30 ; Program end');
    return out.join('\n') + '\n';
  }

  // A pen or drag knife: Z0 stays on the stock's top and the tip goes no
  // lower than its Max plunge (the tool table's flute_length, which ncSender
  // calls Max plunge for these types: params.toolMaxPlungeMm), whatever
  // Total Depth, Depth of Cut, pecks or a chamfer ask. The depths are
  // capped first, so the passes are planned for it, then any Z word still
  // below it (G53 and $SAFEZ lines aside) is raised to it. Without
  // a Max plunge the depths are as typed.
  function penMaxPlunge(params) {
    if (!params || toolSpins(params) || !(params.toolMaxPlungeMm > 0)) return 0;
    return isImperial ? params.toolMaxPlungeMm / 25.4 : params.toolMaxPlungeMm;
  }
  // Program text is printable ASCII: Grbl counts bytes, not characters,
  // and some senders and controllers choke on anything else. Comments get
  // a degree sign, a times sign or a user's tool name: spelled out, or
  // accents dropped; anything else left is an underscore.
  var ASCII_SPELLED = { '°': ' deg', '×': 'x', '≈': 'about ', '−': '-', '–': '-', '—': '-',
    '‘': "'", '’': "'", '“': '"', '”': '"', '…': '...', '≤': '<=', '≥': '>=',
    '±': '+/-', 'µ': 'u', 'μ': 'u', '½': '1/2', '¼': '1/4', '¾': '3/4',
    '²': '2', '³': '3', ' ': ' ', 'ß': 'ss', 'æ': 'ae', 'Æ': 'AE', 'ø': 'o', 'Ø': 'O' };
  function asciiText(s) {
    return s.replace(/[^\n\x20-\x7e]/g, function(c) {
      if (ASCII_SPELLED[c] != null) return ASCII_SPELLED[c];
      var plain = c.normalize ? c.normalize('NFKD').replace(/[^\x20-\x7e]/g, '') : '';
      return plain || (c === '\t' || c === '\r' ? c : '_');
    });
  }
  function asciiOnly(gen) {
    return function() {
      var out = gen.apply(null, arguments);
      return typeof out === 'string' ? asciiText(out) : out;
    };
  }

  function penLimited(gen) {
    return function(params) {
      var max = penMaxPlunge(params);
      if (!max) return gen.apply(null, arguments);
      var p = Object.assign({}, params);
      if (p.depth > max) p.depth = max;
      if (p.depthOfCut > p.depth) p.depthOfCut = p.depth;
      if (p.peckDepth > p.depth) p.peckDepth = p.depth;
      if (p.tabs && !(p.tabs.height < p.depth)) p.tabs = null;
      var out = gen.apply(null, [p].concat([].slice.call(arguments, 1)));
      if (typeof out !== 'string') return out;
      var floor = -max, dp = isImperial ? 4 : 3;
      var word = 'Z' + (Math.ceil(floor * Math.pow(10, dp) - 1e-9) / Math.pow(10, dp)).toFixed(dp);
      return out.split('\n').map(function(line) {
        if (/^\s*[($]/.test(line) || /\bG53\b/.test(line)) return line;
        var cut = line.search(/[;(]/), code = cut < 0 ? line : line.slice(0, cut), rest = cut < 0 ? '' : line.slice(cut);
        return code.replace(/Z(-?\d*\.?\d+)/g, function(m, v) { return +v < floor - 1e-9 ? word : m; }) + rest;
      }).join('\n');
    };
  }

  // The highest a hop above the stock may go: params.hopCeilingMm, in work
  // mm (Safe Z or the top of Z travel, whichever is lower, less the work
  // offset's Z), when the dialog knows it. Z0 close under it (stock near the
  // top of travel) would make a hop of safeHopDelta run past the soft limit
  // (ALARM:2). Every Z above it comes down to it (above the stock's top a
  // move is in the air: hops, a ramp's or helix's start) while it still
  // clears the stock's top (Z0, or the Planer's Starting Thickness) by
  // hopMinClear; otherwise the program is left as is, with a warning in its
  // header, for the run note to explain. The work offset's Z includes the
  // loaded tool's length (params.hopTool): after a change to another tool,
  // whose length isn't known yet, the hops can't be placed, so they're left
  // as they are and the header says why.
  var hopMinClear = isImperial ? 0.02 : 0.5;
  function hopLimited(gen) {
    return function(params) {
      var out = gen.apply(null, arguments);
      var cap = params && params.hopCeilingMm;
      if (typeof out !== 'string' || typeof cap !== 'number' || !isFinite(cap)) return out;
      var dp = isImperial ? 4 : 3, scale = Math.pow(10, dp);
      var ceil = Math.floor((isImperial ? cap / 25.4 : cap) * scale + 1e-6) / scale;
      var tool = params.toolNumber > 0 ? params.toolNumber : 0, otherTool = tool > 0 && tool !== params.hopTool;
      var stockTop = params.mode === 'thickness' && params.startingThickness > 0 ? params.startingThickness : 0;
      var lines = out.split('\n'), over = false;
      var split = function(line) {
        var cut = line.search(/[;(]/);
        return cut < 0 ? [line, ''] : [line.slice(0, cut), line.slice(cut)];
      };
      lines.forEach(function(line) {
        if (/^\s*\(/.test(line) || /\bG53\b/.test(line)) return;
        var zw = /Z(-?\d*\.?\d+)/i.exec(split(line)[0]);
        if (zw && +zw[1] > ceil + 1e-9) over = true;
      });
      if (!over) return out;
      var room = !otherTool && ceil >= stockTop + hopMinClear - 1e-9;
      var word = 'Z' + ceil.toFixed(dp), note = otherTool
        ? '(WARNING: hops not lowered to ' + word + ': T' + tool + ' not loaded, length unknown)'
        : room ? '(Hops lowered to ' + word + ', under Safe Z or the Z travel)'
        : '(WARNING: only ' + word + ' above Z0 under Safe Z or the Z travel)';
      var placed = false;
      out = lines.map(function(line) {
        if (!placed && /^\(Z0: /.test(line)) { placed = true; return line + '\n' + note; }
        if (!room || /^\s*\(/.test(line) || /\bG53\b/.test(line)) return line;
        var parts = split(line), code = parts[0];
        return code.replace(/Z(-?\d*\.?\d+)/gi, function(m, v) { return +v > ceil + 1e-9 ? word : m; }) + parts[1];
      }).join('\n');
      return placed ? out : note + '\n' + out;
    };
  }

  // Why the programs can't run as one, or [] when they can. Each program
  // starts with whatever bit the one before it left in the spindle, so a
  // program with no tool change of its own (its bit typed in, not picked
  // from the tool library) must use that same bit, of the same kind (a
  // V-bit, pen, drag knife or laser isn't an end mill of its width); and
  // they must all run in the same work offset. A saved merge is read as the
  // programs it holds, each with its own header.
  function mergeProblems(parts) {
    var problems = [], held = null, first = true;
    var say = function(b) {
      if (!b || (!b.text && !b.kind && !b.tool)) return 'unknown';
      var size = (b.text || 'unknown size') + (b.kind ? ' ' + b.kind : '');
      return b.tool ? 'T' + b.tool + ', ' + size : size;
    };
    var info = parts.map(function(p) {
      var found = 'none', runs = [], run = null, kind = '';
      String(p.gcode).split(/\r?\n/).forEach(function(line) {
        var t = line.trim();
        if (/^\(QuickCut: /.test(t)) kind = '';
        if (/^\(V-bit: /.test(t)) kind = 'V-bit';
        var e = /^\(Entry: straight down, no ramps, for a ([a-z ]+)\)/.exec(t);
        if (e) kind = e[1];
        var d = /^\(Bit Diameter: ([\d.]+)(mm|inch)/.exec(t);
        if (d) {
          run = { mm: parseFloat(d[1]) * (d[2] === 'inch' ? 25.4 : 1), text: d[1] + (d[2] === 'inch' ? ' in' : ' mm'), kind: kind, tool: null };
          runs.push(run);
        }
        var code = line.replace(/\([^)]*\)/g, '').replace(/;.*$/, '').replace(/\s+/g, '').toUpperCase();
        var w = /G5(4|5|6|7|8|9(\.[123])?)(?![0-9.])/.exec(code);
        if (w && found === 'none') found = w[0];
        if (/M0*6(?![0-9.])/.test(code)) {
          if (!run) { run = { mm: null, text: '', kind: '', tool: null }; runs.push(run); }
          if (run.tool === null) run.tool = (/T0*(\d+)/.exec(code) || [, ''])[1];
        }
      });
      if (!runs.length) runs.push({ mm: null, text: '', kind: '', tool: null });
      return { name: p.name, wcs: found, runs: runs };
    });
    info.forEach(function(p, i) {
      var said = false;
      p.runs.forEach(function(r, k) {
        if (r.tool !== null) { held = r; first = false; return; }
        var same = held && r.mm != null && held.mm != null && Math.abs(held.mm - r.mm) < 0.002 && held.kind === r.kind;
        if (!first && !same && !said) {
          said = true;
          problems.push('Program ' + (i + 1) + ' (' + p.name + ') has no tool change' + (k ? ' before its part ' + (k + 1) : '') +
            ', so it would cut with the bit ' + (k ? 'already in the spindle' : 'program ' + i + ' leaves in the spindle') + ' (' + say(held) + '), not its own (' + say(r) + ').' +
            ' Merge only programs that use the same bit, or, with a tool changer, pick its bit from the tool library and Generate it again.');
        }
        held = { mm: r.mm, text: r.text, kind: r.kind, tool: held && same ? held.tool : null };
        first = false;
      });
    });
    var used = info.map(function(p) { return p.wcs; });
    if (used.some(function(w) { return w !== used[0]; })) {
      problems.push('They don’t all run in the same work offset (' + info.map(function(p, i) {
        return (i + 1) + ': ' + (p.wcs === 'none' ? 'the active one' : p.wcs);
      }).join(', ') + '), so one would cut in the wrong place.');
    }
    return problems;
  }

  // True when the shape leaves the bit nothing to cut (an inner cut no
  // bigger than the bit), the cases where its program holds only a WARNING
  // comment. The same tests as the generators; the dialog refuses it at the
  // size field first.
  // A path radius within this of 0 is nothing to cut: cos(60 deg) rounds a
  // triangle two bits across to 2e-16, whose clearing rings then fail.
  var NOTHING_EPS = 1e-6;

  function nothingToCut(shape, params) {
    if (params.chamfer && params.chamfer.width > 0) return false;
    if (shape === 'circle') return computeCircleGeom(params).pathRadius <= NOTHING_EPS;
    if (shape === 'polygon') {
      if (params.kind === 'star') {
        var r = params.bitDiameter / 2;
        var valid = params.innerDiameter > 0 && params.innerDiameter < params.diameter;
        return valid && !starOutline(params, params.cutType === 'outer' ? r : -r);
      }
      return computePolygonGeom(params).pathRadius <= NOTHING_EPS;
    }
    if (shape === 'rectangle') {
      if (params.triangle || isSmoothKind(params) || isTrapezoid(params)) {
      // A shape that isn't one (no rise, sides that don't meet) is its own problem.
      // Clearing's offset is the inner cut's; its inset search is slow (each keystroke).
      var inner = params.cutType === 'clearing' ? Object.assign({}, params, { cutType: 'inner' }) : params;
      return !convexShapeProblem(params) && !computeTrapezoidGeom(inner).segs;
    }
      var g = computeRectangleGeom(params);
      return g.halfW <= 0 || g.halfH <= 0;
    }
    return false;
  }

  var api = {
    nothingToCut: nothingToCut,
    generateRectangleProgram: generateRectangleProgram,
    mergePrograms: mergePrograms,
    mergeProblems: mergeProblems,
    generateRectangleClearingProgram: generateRectangleClearingProgram,
    generateCircleProgram: generateCircleProgram,
    generateCircleClearingProgram: generateCircleClearingProgram,
    circleChamferPlan: circleChamferPlan,
    chamferPlanFor: chamferPlanFor,
  keyholeOpening: keyholeOpening,
    generatePlanerProgram: generatePlanerProgram,
    generateJointerProgram: generateJointerProgram,
    generateCutterProgram: generateCutterProgram,
    generatePolygonProgram: generatePolygonProgram,
    isTrapezoid: isTrapezoid,
    isTriangle: isTriangle,
    convexShapeProblem: convexShapeProblem,
    starVertices: starVertices,
    starOutline: starOutline,
    concentricPlan: concentricPlan,
    concentricFits: concentricFits,
    placeSegs: placeSegs,
    solveTriangle: solveTriangle,
    triangleMeasures: triangleMeasures,
    computeTrapezoidGeom: computeTrapezoidGeom,
    convexOutline: convexOutline,
    trapezoidCorners: trapezoidCorners,
    generatePolygonClearingProgram: generatePolygonClearingProgram,
    generateKeyholeProgram: generateKeyholeProgram,
    generateCornerProgram: generateCornerProgram,
    cornerRadiusPlan: cornerRadiusPlan,
    cornerEdgeRadiusMax: cornerEdgeRadiusMax,
    cornerReach: cornerReach,
    cornerPath: cornerPath,
    generateDrillProgram: generateDrillProgram,
    computePatternPositions: computePatternPositions,
    computePatternAnchorShift: computePatternAnchorShift,
    tabIntervals: tabIntervals,
    innerLeavesNoSlug: innerLeavesNoSlug,
    patternPositionKeys: patternPositionKeys,
    resolveDrillOrigin: resolveDrillOrigin,
    rectangleCorners: rectangleCorners,
    polygonCorners: polygonCorners,
    shapeOriginOffset: shapeOriginOffset,
    generateSlotProgram: generateSlotProgram,
    slotCenterline: slotCenterline,
    placeSlot: placeSlot,
    slotOutline: slotOutline,
    segmentsBbox: segmentsBbox,
    slotProblem: slotProblem,
    originOffset: originOffset,
    coreSafeZLine: coreSafeZLine,
    programHeader: programHeader,
    programFooter: programFooter,
    startupBlock: startupBlock,
    toolSpins: toolSpins,
    penMaxPlunge: penMaxPlunge
  };
  Object.keys(api).forEach(function(k) { if (/^generate\w*Program$/.test(k)) api[k] = hopLimited(penLimited(api[k])); });
  // Last, around everything else: the program as it's sent is ASCII.
  Object.keys(api).forEach(function(k) { if (/^generate\w*Program$/.test(k)) api[k] = asciiOnly(api[k]); });
  return api;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { makeQuickCutGenerator: makeQuickCutGenerator };
}

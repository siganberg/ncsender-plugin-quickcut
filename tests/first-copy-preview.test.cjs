// The big top views past 400 pattern copies: small, only the first copy is
// drawn, and an X0 Y0 (or a Shift's dot) far from it must not shrink it;
// enlarged, the whole pattern up to 2500. Runs config.html's own functions.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
const fn = (name) => {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) break;
  }
  return html.slice(start, i + 1);
};
const constant = (name) => +html.match(new RegExp('var ' + name + ' = (\\d+);'))[1];
const load = (names, env) => new Function(...Object.keys(env), names.map(fn).join('\n') + '\nreturn { ' + names.join(', ') + ' };')(...Object.values(env));

test('small: the first copy past 400; enlarged: every copy up to 2500', () => {
  const { firstCopyOnly } = load(['firstCopyOnly'], {
    RECT_PREVIEW_MAX: constant('RECT_PREVIEW_MAX'), FULL_PREVIEW_MAX: constant('FULL_PREVIEW_MAX'), previewIsBig: (svg) => svg.big
  });
  const on = (n, big) => firstCopyOnly(n, { big });
  assert.deepStrictEqual([on(400, false), on(401, false), on(400, true), on(401, true), on(2500, true), on(2501, true)],
    [false, true, false, false, false, true]);
});

// A 30 x 20 copy about its own center; its view keeps ~25 view units of
// margin, at 70 / 30 units per mm: ~11 mm past its edges.
const box = { x0: -15, y0: -10, x1: 15, y1: 10 };
const far = (firstOnly, o, shift) => load(['farOrigin'], {
  $: () => ({ disabled: false }), insetShiftMode: () => !!shift, insetXY: () => shift || { x: 60, y: 60 }
}).farOrigin(firstOnly, 'rect', o, box);

test('X0 Y0 off the first copy is left out, with its offsets', () => {
  assert.deepStrictEqual(far(true, { x: 900, y: 900 }), { origin: true, marks: true });
  assert.deepStrictEqual(far(true, { x: 0, y: -900 }), { origin: true, marks: true });
});
test('X0 Y0 by the first copy stays, with its offsets', () => {
  assert.deepStrictEqual(far(true, { x: -15, y: -10 }), { origin: false, marks: false });
  assert.deepStrictEqual(far(true, { x: -20, y: -15 }, { x: 5, y: 5 }), { origin: false, marks: false });
});
test('a Shift from a near X0 Y0 to the far pattern dot loses only its offsets', () => {
  assert.deepStrictEqual(far(true, { x: 10, y: 10 }, { x: 410, y: 410 }), { origin: false, marks: true });
});
test('with every copy drawn nothing is left out', () => {
  assert.deepStrictEqual(far(false, { x: 900, y: 900 }, { x: 410, y: 410 }), { origin: false, marks: false });
});

test('relief outlines: one worked out per angle, each copy its own moved', () => {
  const { reliefOutlines } = load(['pointsPathD', 'reliefOutlines'], {});
  let worked = 0;
  const copies = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 5, rotDeg: 90 }, { x: 7, y: 5, rotDeg: 90 }];
  const Tc = (i) => (x, y) => copies[i].rotDeg ? { x: copies[i].x - y, y: copies[i].y + x } : { x: copies[i].x + x, y: copies[i].y + y };
  const pts = (T) => [T(0, 0), T(2, 0), T(2, 1)];
  const out = reliefOutlines(copies, Tc, (T) => { worked++; return pts(T); });
  assert.strictEqual(worked, 2);
  out.forEach((d, i) => assert.strictEqual(d, 'M' + pts(Tc(i)).map((q) => q.x.toFixed(3) + ',' + q.y.toFixed(3)).join(' L') + ' Z'));
});

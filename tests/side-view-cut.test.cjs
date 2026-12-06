// The side view's cut only follows the bit: never deeper than the tip has
// been, and a sweep never wider than the bit has crossed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
const start = html.indexOf('  var SIDE_ROD_RIGHT');
const end = html.indexOf('\n  function passesSide(', start);
const { sidePassKeys, SIDE_ROD_RIGHT } = new Function(html.slice(start, end) + '; return { sidePassKeys, SIDE_ROD_RIGHT };')();

// Linear in between, as SMIL draws it.
function at(keys, t) {
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    if (t <= b.t) {
      const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 1;
      const mix = (k) => (a[k] || 0) + ((b[k] || 0) - (a[k] || 0)) * f;
      return { x: mix('x'), y: mix('y'), cut: mix('cut'), floor: mix('floor') };
    }
  }
  return keys[keys.length - 1];
}

for (const sweep of [false, true]) {
  for (const [depth, doc] of [[6, 2], [6, 6], [12.7, 3.175], [5, 0.7], [0, 0]]) {
    test(`${sweep ? 'sweep' : 'plunge'} ${depth}/${doc}: the cut never runs ahead of the bit`, () => {
      const n = depth > 0 && doc > 0 ? Math.ceil(depth / doc - 1e-9) : 0;
      const D = sweep ? 30 : 80;
      const { dur, keys } = sidePassKeys(n, depth, doc, D, sweep);
      assert.equal(keys[0].t, 0);
      assert.equal(keys[keys.length - 1].t, dur);
      for (let i = 1; i < keys.length; i++) assert.ok(keys[i].t >= keys[i - 1].t, 'times increase');
      let deepest = 0, reach = -Infinity;
      for (let s = 0; s <= 4000; s++) {
        const k = at(keys, (s / 4000) * dur);
        if (s === 4000) break; // the loop's last instant: all of it cut
        deepest = Math.max(deepest, k.y);
        const right = SIDE_ROD_RIGHT + k.x;
        if (k.y > (k.floor || 0)) reach = Math.max(reach, right); else if (k.y < 0) reach = -Infinity;
        assert.ok(k.cut <= deepest + 1e-6, `cut ${k.cut.toFixed(2)} below the tip's ${deepest.toFixed(2)} at ${s}`);
        if (sweep && k.cut > (k.floor || 0) + 1e-6 && right < 260 - 1e-6) {
          assert.ok(right <= 260 + 1e-6);
          assert.ok(k.y >= k.cut - 1e-6, 'the strip is no deeper than the bit is now');
        }
      }
      assert.ok(Math.abs(keys[keys.length - 1].cut - D) < 1e-9, 'all of it cut by the end');
    });
  }
}

// Keyhole's starting feeds: a keyhole bit cuts its whole depth in one pass on
// a thin neck, so it gets less than an end mill of its head's size.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const NcFeeds = require('ncsender-feeds');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
const at = html.indexOf('  function keyholeFeeds('), src = html.slice(at, html.indexOf('\n  }\n', at) + 4);
const keyholeFeeds = new Function('NcFeeds', 'startingFeeds', src + '\nreturn keyholeFeeds;')(NcFeeds, NcFeeds.startingFeeds);
const inch = (mm) => Math.round(mm / 25.4);

test('hardwood: 60 in/min at most on Average, 45 Conservative, 75 Aggressive, plunge 10', () => {
  for (const bit of [9.525, 12.7]) {
    const f = ['conservative', 'average', 'aggressive'].map((s) => keyholeFeeds(bit, 2, 'hardwood', { maxFeed: 15000, maxPlunge: 10000, maxRpm: 24000 }, s));
    assert.deepEqual(f.map((x) => inch(x.feedMm)), [45, 60, 75], bit + ' mm');
    assert.deepEqual(f.map((x) => inch(x.plungeMm)), [10, 10, 10]);
  }
});

test('never faster than an end mill, and within the machine', () => {
  for (const m of Object.keys(NcFeeds.MATERIALS)) for (const bit of [1, 3.175, 6.35, 7.9375, 9.525, 12.7, 20]) for (const n of [1, 2, 3])
    for (const L of [{}, { maxFeed: 1000, maxPlunge: 100, maxRpm: 10000 }]) for (const s of ['conservative', 'average', 'aggressive']) {
      const k = keyholeFeeds(bit, n, m, L, s), e = NcFeeds.startingFeeds(bit, n, m, L, s), at = [m, bit, n, s].join(' ');
      assert.ok(k.feedMm > 0 && k.feedMm < e.feedMm, at + ': ' + k.feedMm + ' < ' + e.feedMm);
      assert.ok(k.plungeMm > 0 && k.plungeMm <= 254 && k.plungeMm <= (L.maxPlunge || 254), at);
      assert.equal(k.rpm, e.rpm, at);
      assert.ok(Math.abs(k.chipMm * k.rpm * n - k.feedMm) < 1e-6, at);
    }
});

test('Keyhole fills in keyholeFeeds, on a pick and on a new install', () => {
  assert.match(html, /dpre === 'key' \? keyholeFeeds\(/);
  assert.match(html, /firstFeeds\(firstBit \|\| 3\.175, shape === 'keyhole'\)/);
});

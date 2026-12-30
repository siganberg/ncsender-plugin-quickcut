// Drill's starting feeds with a drill: by its bite each turn, not an end
// mill's plunge, which turned a 1/8" drill 18000 RPM at 7.6 in/min and
// burned hardwood.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const NcFeeds = require('ncsender-feeds');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
const cut = (from, to) => { const a = html.indexOf(from); assert.ok(a > 0, from); return html.slice(a, html.indexOf(to, a) + to.length); };
const src = cut('  var DRILL_TURN = {', '};\n') + cut('  function drillFeeds(', '\n  }\n') + cut('  function isEndMillFill(', '\n  }\n');
const { drillFeeds, isEndMillFill } = new Function('NcFeeds', 'startingFeeds', src + '\nreturn { drillFeeds, isEndMillFill };')(NcFeeds, NcFeeds.startingFeeds);
const PI = { maxFeed: 15000, maxPlunge: 10000, maxRpm: 24000, minRpm: 1000 };

test('a 1/8" drill in hardwood: 8000 RPM, 30 in/min', () => {
  // 80 m/min at the rim of 3.175 mm = 8020 RPM; 3% of 3.175 = 0.09525 mm a turn; x 8000 = 762 mm/min
  assert.deepEqual(drillFeeds(3.175, 'hardwood', PI, 'average'), { rpm: 8000, chipMm: 762 / 8000, feedMm: 762, plungeMm: 762, capped: false, drill: true });
  // Conservative the same (a slower plunge burns), Aggressive x1.25
  assert.equal(drillFeeds(3.175, 'hardwood', PI, 'conservative').plungeMm, 762);
  assert.ok(Math.abs(drillFeeds(3.175, 'hardwood', PI, 'aggressive').plungeMm - 952.5) <= 0.5); // 762 x 1.25
  // At most 0.15 mm a turn: 6.35 x 0.03 = 0.19
  assert.equal(drillFeeds(6.35, 'hardwood', PI, 'average').plungeMm, 1200);
});

test('every material, size and machine: within the limits, and never less bite than an end mill\u2019s plunge gave', () => {
  for (const m of [...Object.keys(NcFeeds.MATERIALS), 'other']) for (const bit of [0.3, 1, 2, 3.175, 4, 5, 6.35, 12.7, 25.4])
    for (const L of [{}, PI, { maxPlunge: 500, maxRpm: 10000, minRpm: 10000 }, { maxPlunge: 300, maxRpm: 24000, minRpm: 0 }, { maxRpm: 6000 }])
      for (const s of ['conservative', 'average', 'aggressive']) {
        const f = drillFeeds(bit, m, L, s), at = [m, bit, JSON.stringify(L), s].join(' ');
        assert.ok(f.rpm > 0 && f.rpm <= (L.maxRpm || 24000) && f.rpm >= Math.min(L.maxRpm || 24000, Math.max(8000, L.minRpm || 0)), at + ' RPM ' + f.rpm);
        assert.ok(f.plungeMm > 0 && f.plungeMm <= (L.maxPlunge || Infinity), at);
        assert.equal(f.feedMm, f.plungeMm);
        const e = NcFeeds.startingFeeds(bit, 1, m, L, s);
        assert.ok(f.plungeMm / f.rpm >= e.plungeMm / e.rpm, at + ': ' + f.plungeMm / f.rpm);
      }
});

test('a slow Z axis brings the RPM down before the bite', () => {
  // 1 mm in MDF: 0.04 mm a turn at 18000 = 720 mm/min; $112 500 gives 12500 RPM, the bite kept
  const f = drillFeeds(1, 'mdf', { maxPlunge: 500, maxRpm: 24000 }, 'average');
  assert.deepEqual([f.rpm, f.plungeMm, f.capped], [12500, 500, false]);
  assert.equal(drillFeeds(3.175, 'mdf', { maxPlunge: 500 }, 'average').capped, true);
});

test('QuickCut\u2019s old end mill feeds are told from typed ones', () => {
  assert.equal(isEndMillFill(3.175, 643, 193, PI), true); // the program that burned: hardwood, Aggressive, 1 flute
  assert.equal(isEndMillFill(3.175, 386, 116, PI), true); // Conservative
  assert.equal(isEndMillFill(3.175, 643, 635, PI), false); // a plunge typed
  assert.equal(isEndMillFill(12.7, 635, 381, PI), false); // 25 / 15 in/min typed on Keyhole
  const d = drillFeeds(3.175, 'hardwood', PI, 'average');
  assert.equal(isEndMillFill(3.175, d.feedMm, d.plungeMm, PI), false);
});

test('Drill fills them in for a drill, and keeps its own RPM', () => {
  assert.match(html, /drillTool\(\) \? drillFeeds\(/);
  assert.match(html, /function ownRpm\(\) \{ return state\.currentTab === 'drill' && !state\.chamferMode; \}/);
});

test('which tools are drills', () => {
  const at = html.indexOf('  function isDrill('), isDrill = new Function(html.slice(at, html.indexOf('\n  }\n', at) + 4) + '\nreturn isDrill;')();
  for (const t of [['drill', 'anything'], ['', '1/8" Drill'], ['flat', '1/8 drill bit'], ['flat', 'Brad point 5mm'], ['flat', 'Drillbit 1/8']]) assert.equal(isDrill({ type: t[0], name: t[1] }), true, t.join(' '));
  for (const t of [['flat', 'Drill Endmill 1/8'], ['flat', '1/8" Milling drill'], ['', 'Drill mill'], ['flat', 'Compression endmill, drill point'], ['flat', 'Countersink w/ drill'],
    ['v-bit', 'Spot drill'], ['flat', '1/4 end mill'], ['pen', 'drill']]) assert.equal(isDrill({ type: t[0], name: t[1] }), false, t.join(' '));
  assert.equal(isDrill(null), false);
});

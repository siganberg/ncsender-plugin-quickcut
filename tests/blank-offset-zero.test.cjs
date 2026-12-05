// Offset and turn fields (0 = none) read 0 when left blank; sizes, depths,
// spacings and V / tip angles stay errors when blank.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
const start = html.indexOf('  function zeroWhenBlank(');
assert.ok(start >= 0, 'zeroWhenBlank not found');
const src = html.slice(start, html.indexOf('\n  }\n', start) + 4);
const zeroWhenBlank = new Function(src + '; return zeroWhenBlank;')();

test('offsets and turns fill 0 when left blank', () => {
  for (const id of ['qc-circ-inset', 'qc-circ-inset-y', 'qc-rect-inset', 'qc-slt-inset-y', 'qc-drl-inset',
    'qc-circ-pattern-angle', 'qc-drl-pattern-start-angle', 'qc-rect-start-angle', 'qc-poly-start-angle',
    'qc-key-start-angle', 'qc-slt-angle']) assert.equal(zeroWhenBlank(id), true, id);
});

test('sizes, depths, spacings and tool angles stay errors when blank', () => {
  for (const id of ['qc-circ-diameter', 'qc-circ-depth', 'qc-bit', 'qc-feed', 'qc-circ-pattern-x-dist',
    'qc-circ-pattern-total-angle', 'qc-chamfer-angle', 'qc-rect-tri-left-angle', 'qc-rect-tri-peak-offset',
    'qc-meas-angle', 'qc-slt-sweep', 'qc-chamfer-cut-depth']) assert.equal(zeroWhenBlank(id), false, id);
});

test('every field it fills exists and has a validation rule', () => {
  const ids = [...html.matchAll(/id="(qc-[a-z0-9-]+)"/g)].map(m => m[1]).filter(zeroWhenBlank);
  assert.ok(ids.length >= 15, 'found ' + ids.length);
  for (const id of ids) assert.ok(new RegExp("'" + id + "': +\\{").test(html), id + ' has no rule');
});

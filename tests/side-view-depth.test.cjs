// The side views draw Total Depth, Depth of Cut and the tabs' height: typing in
// those fields must redraw them (Circle, Polygon, Slot and Keyhole once didn't).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');

function body(name) {
  const start = html.indexOf('  function ' + name + '(');
  assert.ok(start >= 0, name + ' not found');
  const end = html.indexOf('\n  }\n', start);
  return html.slice(start, end);
}

const forms = {
  wireRectangleForm: ['updateRectanglePreview', ['qc-rect-depth', 'qc-rect-step', 'qc-rect-tabs-height']],
  wireCircleForm: ['updateCirclePreview', ['qc-circ-depth', 'qc-circ-step', 'qc-circ-tabs-height']],
  wirePolygonForm: ['updatePolygonPreview', ['qc-poly-depth', 'qc-poly-step', 'qc-poly-tabs-height']],
  wireSlotForm: ['updateSlotPreview', ['qc-slt-depth', 'qc-slt-step', 'qc-slt-tabs-height']],
  wireKeyholeForm: ['updateKeyholePreview', ['qc-key-depth']],
};

for (const [wire, [update, ids]] of Object.entries(forms)) {
  test(wire + ': depth fields redraw the side view', () => {
    const src = body(wire);
    for (const id of ids) {
      const list = new RegExp("\\[[^\\]]*'" + id + "'[^\\]]*\\]\\.forEach\\(function\\(id\\) \\{ \\$\\(id\\)\\.addEventListener\\('input', " + update + '\\)');
      const one = new RegExp("\\$\\('" + id + "'\\)\\.addEventListener\\('input', " + update + '\\)');
      assert.ok(list.test(src) || one.test(src), id + ' has no input listener calling ' + update);
    }
  });
}

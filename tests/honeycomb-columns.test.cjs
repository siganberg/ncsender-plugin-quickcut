// Honeycomb's X Count counts columns, the shifted ones included, as its
// Y Count counts rows. The dialog turns the column count into what the
// program takes (copies per full row + Symmetric Ends) and back; these
// helpers live only in config.html, so they're taken from there.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeQuickCutGenerator } = require('../lib/quickcut-gcode.cjs');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');
function source(name) {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}' && --depth === 0) break;
  }
  return html.slice(start, i + 1);
}
const take = (name) => new Function('return ' + source(name))();
const honeycombColumns = take('honeycombColumns');
const honeycombFromColumns = take('honeycombFromColumns');
const gen = makeQuickCutGenerator(false);

function columnsOf(positions) {
  return new Set(positions.map((p) => p.x.toFixed(6))).size;
}
function rowsOf(positions) {
  return new Set(positions.map((p) => p.y.toFixed(6))).size;
}

test('honeycomb: the program cuts as many columns as X Count, rows as Y Count', () => {
  for (let cols = 1; cols <= 12; cols++) {
    for (let rows = 1; rows <= 6; rows++) {
      const c = honeycombFromColumns(cols, rows);
      const pos = gen.computePatternPositions({ enabled: true, style: 'honeycomb', xDist: 10, yDist: 8, xCount: c.xCount, yCount: rows, hexTrim: c.hexTrim });
      // One column holds only the full rows' copies.
      const expectRows = cols === 1 && rows > 1 ? Math.ceil(rows / 2) : rows;
      assert.equal(columnsOf(pos), cols, cols + ' columns x ' + rows + ' rows');
      assert.equal(rowsOf(pos), expectRows, cols + ' columns x ' + rows + ' rows');
    }
  }
});

test('honeycomb: the user case, X Count 2 with 10 rows, is two columns', () => {
  const c = honeycombFromColumns(2, 10);
  const pos = gen.computePatternPositions({ enabled: true, style: 'honeycomb', xDist: 25.4, yDist: 3.879, xCount: c.xCount, yCount: 10, hexTrim: c.hexTrim });
  assert.deepEqual([...new Set(pos.map((p) => p.x))].sort((a, b) => a - b), [0, 12.7]);
  assert.equal(pos.length, 10);
});

test('honeycomb: saved settings show as their column count and come back the same', () => {
  for (let xCount = 1; xCount <= 8; xCount++) {
    for (const hexTrim of [false, true]) {
      for (let rows = 1; rows <= 5; rows++) {
        const cols = honeycombColumns(xCount, hexTrim, rows);
        const pos = gen.computePatternPositions({ enabled: true, style: 'honeycomb', xDist: 10, yDist: 8, xCount, yCount: rows, hexTrim });
        assert.equal(cols, columnsOf(pos), 'shown count = columns cut');
        const back = honeycombFromColumns(cols, rows);
        const again = gen.computePatternPositions({ enabled: true, style: 'honeycomb', xDist: 10, yDist: 8, xCount: back.xCount, yCount: rows, hexTrim: back.hexTrim });
        assert.deepEqual(again, pos, 'same layout after loading and saving');
      }
    }
  }
});

// The program's header counts columns too, so it matches the X Count box
// and the file name tag.
test('honeycomb header names the columns the box shows', () => {
  const circle = { diameter: 5, cutType: 'inner', bitDiameter: 3, depth: 1, depthOfCut: 1, feedRate: 1000, plungeFeedRate: 300, spindleRpm: 18000 };
  for (let columns = 1; columns <= 7; columns++) for (const rows of [1, 2, 5]) {
    if (columns === 1 && rows <= 2) continue; // one copy (shifted rows are empty): no pattern line
    const c = honeycombFromColumns(columns, rows);
    const g = gen.generateCircleProgram(Object.assign({}, circle, { pattern: { enabled: true, style: 'honeycomb', xDist: 20, yDist: 10,
      xCount: c.xCount, hexTrim: c.hexTrim, yCount: rows } }));
    assert.match(g, new RegExp('^\\(Pattern: Honeycomb ' + columns + 'x' + rows + ' ', 'm'), `${columns} columns, ${rows} rows`);
  }
});

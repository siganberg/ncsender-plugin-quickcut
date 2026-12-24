// Reopening QuickCut on the Star tab shows Star's fields. wireTabs restores
// the last tab (setting qc-poly-kind to "star" and firing change) before
// wirePolygonForm adds the menu's change listener, so wirePolygonForm itself
// must show the kind the menu holds. Runs config.html's wirePolygonForm with
// the page stubbed.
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

function open(kind) {
  const log = [];
  const els = {};
  const el = (id) => els[id] || (els[id] = {
    id, value: id === 'qc-poly-kind' ? kind : '', style: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener(type) { log.push('listen ' + id + ' ' + type); },
    setAttribute() {}, getAttribute: () => '', querySelector: () => el(id + '>'), querySelectorAll: () => [],
    closest: () => el(id + '^'), appendChild() {}, insertBefore() {}
  });
  const stub = function () { return stub; };
  const env = new Proxy({
    $: el,
    polyKind: () => el('qc-poly-kind').value,
    showPolyKind: (picked) => log.push('show ' + el('qc-poly-kind').value + ' picked=' + picked)
  }, {
    has: (t, k) => k !== 'undefined' && typeof k === 'string' && !(k in globalThis && !(k in t)),
    get: (t, k) => (k in t ? t[k] : stub)
  });
  const wire = new Function('env', 'with (env) { ' + fn('wirePolygonForm') + '\nreturn wirePolygonForm; }')(env);
  wire();
  return log;
}

test('init restores the last tab before the Polygon form listens to its menu', () => {
  const init = html.indexOf('wireTabs();'), wire = html.indexOf('wirePolygonForm();');
  assert.ok(init >= 0 && wire >= 0 && init < wire, 'if this order changes, the fix may no longer be needed');
});

test('a Star tab restored before the listener existed shows Star, as if picked', () => {
  const log = open('star');
  const shows = log.filter((l) => l.startsWith('show'));
  assert.deepStrictEqual(shows, ['show star picked=true']);
  assert.ok(log.indexOf('listen qc-poly-kind change') < log.indexOf(shows[0]), 'shown after the change listener is added');
});

test('a Polygon tab shows Polygon without the pick-time fill-ins', () => {
  assert.deepStrictEqual(open('polygon').filter((l) => l.startsWith('show')), ['show polygon picked=false']);
});

// Help's Preview Motion: the previews are stepped by QuickCut's own clock at
// 30 (Smooth) or 15 (Low Power) frames a second, or held (Still).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');

test('each Preview Motion button has a frame rate, and fewer than the screen\'s 60', () => {
  const fps = JSON.parse(/var MOTION_FPS = (\{[^}]*\})/.exec(html)[1].replace(/(\w+):/g, '"$1":'));
  assert.deepEqual(fps, { smooth: 30, low: 15, still: 0 });
  const seg = /id="qc-motion-seg"[\s\S]*?<\/div>/.exec(html)[0];
  const buttons = [...seg.matchAll(/data-v="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(buttons, Object.keys(fps));
});

test('the previews are held and stepped, not left to run at the screen rate', () => {
  const start = html.indexOf('  function wireIdlePause(');
  const body = html.slice(start, html.indexOf('\n  }\n', start));
  assert.match(body, /svg\.pauseAnimations\(\)/);
  assert.match(body, /svg\.setCurrentTime\(/);
  assert.match(body, /setInterval\(tick, 1000 \/ fps\)/);
  assert.doesNotMatch(body, /unpauseAnimations/, 'nothing lets them run free again');
});

test('the choice is saved and read back', () => {
  assert.match(html, /persistSettings\(\{ common: \{ previewMotion: mode \} \}\)/);
  assert.match(html, /setPreviewMotion\(common\.previewMotion \|\| 'smooth'\)/);
});

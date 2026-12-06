// Help's Preview Motion: Smooth runs the previews at the screen's rate, Low
// Power steps them by QuickCut's own clock at 15 frames a second, Still holds
// them; Auto (the default) is Smooth unless the frames come too slowly.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'config.html'), 'utf8');

test('each Preview Motion button has a frame rate; Smooth keeps the screen\'s', () => {
  const fps = JSON.parse(/var MOTION_FPS = (\{[^}]*\})/.exec(html)[1].replace(/(\w+):/g, '"$1":'));
  assert.deepEqual(fps, { smooth: 60, low: 15, still: 0 });
  const seg = /id="qc-motion-seg"[\s\S]*?<\/div>/.exec(html)[0];
  const buttons = [...seg.matchAll(/data-v="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(buttons, ['auto', ...Object.keys(fps)]);
  assert.match(seg, /data-v="auto" aria-checked="true" class="on"/, 'Auto is the default');
});

test('Low Power holds and steps them; Smooth lets them run; Auto times the frames', () => {
  const start = html.indexOf('  function wireIdlePause(');
  const body = html.slice(start, html.indexOf('\n  }\n', start));
  assert.match(body, /svg\.pauseAnimations\(\)/);
  assert.match(body, /svg\.setCurrentTime\(/);
  assert.match(body, /setInterval\(tick, 1000 \/ fps\)/);
  assert.match(body, /free = !idle && fps >= 60/);
  assert.match(body, /seen = new WeakMap\(\);\n/, 'offsets taken again on every restart');
  assert.match(body, /clearTimeout\(retry\)/, 'one Auto retry at a time');
  assert.match(body, /if \(free\) svg\.unpauseAnimations\(\)/);
  assert.match(body, /autoPick = median > AUTO_SLOW_FRAME_MS \|\| board \? 'low' : 'smooth'/);
  assert.match(html, /var AUTO_SLOW_FRAME_MS = 24;/);
});

test('the choice is saved and read back', () => {
  assert.match(html, /persistSettings\(\{ common: \{ previewMotion: mode \} \}\)/);
  assert.match(html, /setPreviewMotion\(common\.previewMotion \|\| 'auto'\)/);
});

test('Auto counts a Raspberry Pi as a small ARM board, a desktop not', () => {
  const start = html.indexOf('  function smallArmBoard(');
  const src = 'var armArch = false;' + html.slice(start, html.indexOf('\n  }\n', start) + 4);
  const check = (ua, cores, platform = '') => new Function('navigator', src + '; return smallArmBoard();')({ userAgent: ua, hardwareConcurrency: cores, platform });
  // What the Pi's ncSender window reports: a frozen x86_64 user agent, the real chip in platform.
  assert.equal(check('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Electron/33', 4, 'Linux aarch64'), true, 'Pi 5, frozen UA');
  assert.equal(check('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130', 8, 'Linux x86_64'), false, 'PC, platform');
  assert.equal(check('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/130 Electron/33', 4), true, 'Pi 5');
  assert.equal(check('Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 Chrome/120', 4), true, 'Pi, 32-bit');
  assert.equal(check('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130', 8), false, 'PC');
  assert.equal(check('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130', 10), false, 'Mac');
  assert.equal(check('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/130', 12), false, 'a big ARM machine');
  assert.equal(check('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130', 8), false, 'Android');
});

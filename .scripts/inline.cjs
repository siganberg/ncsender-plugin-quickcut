// Copies ncsender-feeds' browser build (window.NcFeeds: startingFeeds,
// MATERIALS; a dev dependency pinned to a tag in package.json) into
// config.html between its BEGIN / END lines: ncSender serves a plugin's
// config.html only, so it can't load other files.
// `node .scripts/inline.cjs --check` fails when the copy is out of date
// (npm test runs it). To take a new version: change the tag in
// package.json, npm install, node .scripts/inline.cjs.
// (ncsender-unit-input is pasted by .scripts/sync-unit-input.mjs.)
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const file = path.join(root, 'config.html');
let html = fs.readFileSync(file, 'utf8');
const libs = [
  ['ncsender-feeds', 'node_modules/ncsender-feeds/dist/feeds.global.js']
];
const stale = [];
for (const [lib, src] of libs) {
  const begin = `/* BEGIN ${lib} */\n`, end = `/* END ${lib} */`;
  const i = html.indexOf(begin), j = html.indexOf(end);
  if (i < 0 || j < i) throw new Error('markers for ' + lib + ' not found');
  if (!fs.existsSync(path.join(root, src))) throw new Error(src + ' not found: run npm install');
  let body = fs.readFileSync(path.join(root, src), 'utf8');
  if (!body.endsWith('\n')) body += '\n';
  if (/<\/script/i.test(body)) throw new Error(src + ' contains </script>');
  if (html.slice(i + begin.length, j) !== body) stale.push(lib);
  html = html.slice(0, i + begin.length) + body + html.slice(j);
}
if (process.argv.includes('--check')) {
  if (stale.length) { console.error('out of date in config.html: ' + stale.join(', ') + ' (run node .scripts/inline.cjs)'); process.exit(1); }
} else {
  fs.writeFileSync(file, html);
  console.log(stale.length ? 'updated ' + stale.join(', ') : 'already up to date');
}

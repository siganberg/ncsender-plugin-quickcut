// Copies ncsender-feeds' dist/feeds.global.js into config.html,
// between its BEGIN/END lines (ncSender serves a plugin's config.html only,
// so the library is pasted in). Usage:
//   node .scripts/sync-feeds.mjs [path to ncsender-feeds]
// (default ../ncsender-feeds). Build the library first (npm run build).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const here = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const lib = path.resolve(process.argv[2] || path.join(here, '..', 'ncsender-feeds'));
const global = fs.readFileSync(path.join(lib, 'dist', 'feeds.global.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(lib, 'package.json'), 'utf8'));
let rev = '';
try { rev = execFileSync('git', ['-C', lib, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); } catch (e) { /* not a git checkout */ }
const file = path.join(here, 'config.html');
const html = fs.readFileSync(file, 'utf8');
const begin = html.indexOf('// BEGIN ncsender-feeds'), end = html.indexOf('// END ncsender-feeds');
if (begin < 0 || end < begin) throw new Error('config.html has no BEGIN/END ncsender-feeds lines');
const head = '// BEGIN ncsender-feeds ' + pkg.version + (rev ? ' (' + rev + ')' : '') +
  ': pasted by node .scripts/sync-feeds.mjs; edit the library, not this.\n';
fs.writeFileSync(file, html.slice(0, begin) + head + global + html.slice(end));
console.log('config.html: ncsender-feeds ' + pkg.version + (rev ? ' ' + rev : ''));

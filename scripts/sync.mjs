/*
 * The site and the extension share the code in docs/lib and docs/vendor. Firefox only loads files from inside the
 * extension's own folder, so this copies what it needs. Run it after changing docs/lib; the tests fail if you forget.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendor = {
  'megajs/dist/main.browser-es.mjs': 'megajs.js', 'megajs/LICENSE': 'megajs.LICENSE',
  'mediabunny/dist/bundles/mediabunny.min.mjs': 'mediabunny.js', 'mediabunny/LICENSE': 'mediabunny.LICENSE',
  'aws4fetch/dist/aws4fetch.esm.mjs': 'aws4fetch.js', 'aws4fetch/LICENSE': 'aws4fetch.LICENSE',
};
if (process.argv.includes('--vendor')) {
  for (const [from, to] of Object.entries(vendor)) fs.copyFileSync(path.join(repo, 'node_modules', from), path.join(repo, 'docs/vendor', to));
}
const shared = path.join(repo, 'extension/shared');
fs.rmSync(shared, { recursive: true, force: true });
for (const dir of ['lib', 'vendor']) fs.cpSync(path.join(repo, 'docs', dir), path.join(shared, dir), { recursive: true, filter: (f) => !/player\.js$|thumbs\.js$/.test(f) });

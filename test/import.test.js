import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { listen, makeSamples, serveFile, startApp, tmp } from './helpers.js';
import { cookieHeader, isPrivateAddress, netscapeCookies } from '../server/net.js';
import { isFastStart, probe } from '../server/media.js';

const samples = tmp('samples');
let site, vv;

before(async () => {
  makeSamples(samples);
  let flaky = 0;
  site = await listen((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (pathname === '/members.mp4' && !/session=abc/.test(req.headers.cookie ?? '')) { res.writeHead(403); return res.end(); }
    if (pathname === '/hotlink.mp4' && req.headers.referer !== `${site.url}/page.html`) { res.writeHead(403); return res.end(); }
    if (pathname === '/page.html') { res.setHeader('Content-Type', 'text/html'); return res.end(`<title>A page</title><video src="/clip.mp4"></video>`); }
    if (pathname === '/empty.html') { res.setHeader('Content-Type', 'text/html'); return res.end('<p>Nothing</p>'); }
    if (pathname === '/redirect') { res.writeHead(302, { Location: '/clip.mp4' }); return res.end(); }
    if (pathname === '/slow.mp4') { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 1e9 }); return res.write('x'); }
    if (pathname === '/flaky.mp4' && !flaky++) {
      const data = fs.readFileSync(path.join(samples, 'clip.mp4'));
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': data.length });
      return res.write(data.subarray(0, 300000), () => setTimeout(() => res.destroy(), 50));
    }
    const name = { '/members.mp4': 'clip.mp4', '/hotlink.mp4': 'clip.mp4', '/flaky.mp4': 'clip.mp4' }[pathname] ?? path.basename(pathname);
    serveFile(req, res, path.join(samples, name));
  });
  vv = await startApp();
});
after(async () => {
  await vv.app.close();
  site.close();
});

const importFrom = async (candidates, extra = {}) => vv.finish((await vv.call('POST', '/api/import', { candidates, ...extra })).data);
const videoOf = async (job) => {
  assert.equal(job.status, 'done', job.error);
  return (await vv.call('GET', `/api/videos/${job.videoId}`)).data;
};

test('sign-in, extension keys and cross-site protection', async () => {
  assert.equal((await fetch(`${vv.base}/api/videos`)).status, 401);
  const bad = await fetch(`${vv.base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"no"}' });
  assert.equal(bad.status, 401);
  const { data } = await vv.call('POST', '/api/tokens', { name: 'Firefox' });
  const as = (url) => fetch(vv.base + url, { headers: { Authorization: `Bearer ${data.token}` } }).then((r) => r.status);
  assert.equal(await as('/api/ping'), 200);
  assert.equal(await as('/api/accounts'), 403);
  assert.equal(await as('/api/videos'), 403);
  await vv.call('DELETE', `/api/tokens/${data.id}`);
  assert.equal(await as('/api/ping'), 401);
  assert.equal((await vv.call('POST', '/api/tokens', { name: 'x' }, { Origin: 'https://evil.example' })).status, 403);
});

test('the website itself is served, and nothing outside its folder', async () => {
  const res = await fetch(vv.base);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await res.text(), /app\.js/);
  assert.equal((await fetch(`${vv.base}/..%2fpackage.json`)).status >= 400, true);
});

test('address checks and cookie handling', () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1']) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ['1.1.1.1', '140.82.114.3', '2606:4700::1111']) assert.ok(!isPrivateAddress(ip), ip);
  const cookies = [
    { name: 'a', value: '1', domain: '.site.com', path: '/', hostOnly: false },
    { name: 'b', value: '2', domain: 'www.site.com', path: '/', hostOnly: true },
    { name: 'c', value: '3', domain: 'other.com', path: '/', hostOnly: true },
  ];
  assert.equal(cookieHeader('https://www.site.com/x', cookies), 'a=1; b=2');
  assert.equal(cookieHeader('https://cdn.site.com/x', cookies), 'a=1');
  assert.equal(cookieHeader('https://notsite.com/x', cookies), '');
  assert.match(netscapeCookies([{ name: 'n', value: 'v\nX', domain: 'a.b', path: '/', hostOnly: true }]), /^a\.b\tFALSE\t\/\tFALSE\t0\tn\tvX$/m);
});

test('private addresses are refused by default', async () => {
  const strict = await startApp({ allowPrivateUrls: false });
  const { data } = await strict.call('POST', '/api/import', { candidates: [{ mode: 'auto', url: `${site.url}/clip.mp4` }] });
  const job = await strict.finish(data);
  assert.equal(job.status, 'error');
  assert.match(job.error, /private network address/);
  await strict.app.close();
});

test('a direct file is saved, made seekable and streamed with ranges', async () => {
  const video = await videoOf(await importFrom([{ mode: 'auto', url: `${site.url}/redirect` }], { title: 'Été / clip: "1"', pageUrl: `${site.url}/page.html`, tags: ['test'] }));
  assert.equal(video.title, 'Été / clip: "1"');
  assert.deepEqual([video.width, video.height, Math.round(video.duration)], [640, 360, 6]);
  const all = await vv.bytes(video.id);
  assert.equal(all.body.length, video.size);
  const file = path.join(samples, 'out.mp4');
  fs.writeFileSync(file, all.body);
  assert.ok(await isFastStart(file));
  assert.ok(!(await isFastStart(path.join(samples, 'clip.mp4'))));
  const part = await vv.bytes(video.id, 'bytes=1000-1999');
  assert.equal(part.status, 206);
  assert.ok(part.body.equals(all.body.subarray(1000, 2000)));
  assert.ok((await vv.bytes(video.id, 'bytes=-500')).body.equals(all.body.subarray(-500)));
  assert.equal((await vv.bytes(video.id, `bytes=${video.size}-`)).status, 416);
  assert.equal((await fetch(`${vv.base}/api/videos/${video.id}/thumb`, { headers: { Cookie: vv.cookie } })).headers.get('content-type'), 'image/jpeg');
});

test('dropped connections resume, logins and referers are honoured', async () => {
  const [flaky, noLogin, login, hotlink] = [
    await importFrom([{ mode: 'direct', url: `${site.url}/flaky.mp4` }]),
    await importFrom([{ mode: 'direct', url: `${site.url}/members.mp4` }]),
    await importFrom([{ mode: 'direct', url: `${site.url}/members.mp4` }], { cookies: [{ name: 'session', value: 'abc', domain: '127.0.0.1', path: '/', hostOnly: true }] }),
    await importFrom([{ mode: 'direct', url: `${site.url}/hotlink.mp4`, referer: `${site.url}/page.html` }]),
  ];
  assert.equal((await videoOf(flaky)).title, 'flaky');
  assert.equal(noLogin.status, 'error');
  assert.match(noLogin.error, /HTTP 403/);
  await videoOf(login);
  await videoOf(hotlink);
});

test('HLS playlists, plain pages, and fallback between candidates', async () => {
  const hls = await videoOf(await importFrom([{ mode: 'stream', url: `${site.url}/master.m3u8` }], { title: 'HLS' }));
  assert.equal(Math.round(hls.duration), 6);
  const page = await videoOf(await importFrom([{ mode: 'auto', url: `${site.url}/page.html` }]));
  assert.match(page.title, /A page/);
  await videoOf(await importFrom([{ mode: 'site', url: `${site.url}/page.html` }, { mode: 'direct', url: `${site.url}/gone.mp4` }, { mode: 'direct', url: `${site.url}/clip.mp4` }]));
  const none = await importFrom([{ mode: 'auto', url: `${site.url}/empty.html` }]);
  assert.equal(none.error, 'No video was found at this address.');
});

test('formats browsers cannot play are converted', async () => {
  const video = await videoOf(await importFrom([{ mode: 'auto', url: `${site.url}/old.mkv` }]));
  const file = path.join(samples, 'converted.mp4');
  fs.writeFileSync(file, (await vv.bytes(video.id)).body);
  const info = await probe(file, vv.config);
  assert.deepEqual([info.videoCodec, info.audioCodec], ['h264', 'aac']);
});

test('uploads in pieces, with a piece sent twice', async () => {
  const data = fs.readFileSync(path.join(samples, 'clip.mp4'));
  const { data: { id } } = await vv.call('POST', '/api/uploads');
  const put = (offset, end) => fetch(`${vv.base}/api/uploads/${id}?offset=${offset}`, { method: 'PUT', headers: { Cookie: vv.cookie, 'Content-Type': 'application/octet-stream' }, body: data.subarray(offset, end) });
  await put(0, 500000);
  await put(400000, 700000);
  assert.equal((await put(900000)).status, 409);
  assert.equal((await (await put(700000)).json()).size, data.length);
  const job = await vv.finish((await vv.call('POST', `/api/uploads/${id}/complete`, { title: 'From disk' })).data);
  assert.equal((await videoOf(job)).title, 'From disk');
  assert.equal(fs.readdirSync(vv.config.tmpDir).length, 0);
});

test('cancelling stops the download', async () => {
  const { data } = await vv.call('POST', '/api/import', { candidates: [{ mode: 'direct', url: `${site.url}/slow.mp4` }] });
  await new Promise((r) => setTimeout(r, 200));
  await vv.call('POST', `/api/jobs/${data.id}/cancel`);
  assert.equal((await vv.finish(data)).status, 'cancelled');
});

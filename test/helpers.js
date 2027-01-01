import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { Storage } from '../docs/vendor/megajs.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const made = [];
export const tmp = (name) => { made.push(fs.mkdtempSync(path.join(os.tmpdir(), `vidvault-${name}-`))); return made.at(-1); };
process.on('exit', () => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

export async function listen(handler) {
  const server = typeof handler === 'function' ? http.createServer(handler) : handler;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
export const readBody = async (req) => { const parts = []; for await (const c of req) parts.push(c); return Buffer.concat(parts); };

/** Sample files. ffmpeg only makes test material; VidVault itself does not use it. */
export function makeSamples(dir) {
  const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir });
  const src = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6'];
  ff(...src, '-c:v', 'libx264', '-g', '48', '-b:v', '2M', '-minrate', '2M', '-maxrate', '2M', '-bufsize', '2M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', 'clip.mp4');
  for (const [name, size] of [['photo.jpg', '1600x1066'], ['small.jpg', '400x267'], ['graphic.png', '500x900'], ['moving.gif', '320x240'], ['modern.webp', '900x600']]) ff('-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=5:duration=1`, ...(name === 'moving.gif' ? [] : ['-frames:v', '1']), name);
  fs.writeFileSync(path.join(dir, 'drawing.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><circle cx="150" cy="100" r="80" fill="teal"/><script>window.top.hacked=1</script></svg>');
  ff('-i', 'clip.mp4', '-c', 'copy', 'clip.mkv');
  ff('-i', 'clip.mp4', '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', '-c:a', 'libopus', 'clip.webm');
  ff('-i', 'clip.mp4', '-c', 'copy', '-hls_time', '2', '-hls_list_size', '0', 'stream.m3u8');
  fs.writeFileSync(path.join(dir, 'key.bin'), crypto.randomBytes(16));
  fs.writeFileSync(path.join(dir, 'keyinfo'), 'key.bin\nkey.bin\n');
  ff('-i', 'clip.mp4', '-c', 'copy', '-hls_time', '2', '-hls_list_size', '0', '-hls_key_info_file', 'keyinfo', 'locked.m3u8');
  ff('-i', 'clip.mp4', '-map', '0:a', '-c', 'copy', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'sound.mp4', 'sound.m3u8');
  ff('-i', 'clip.mp4', '-map', '0:v', '-c', 'copy', '-hls_time', '2', '-hls_list_size', '0', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'picture.mp4', 'picture.m3u8');
  ff('-i', 'clip.mp4', '-map', '0', '-c', 'copy', '-seg_duration', '2', '-f', 'dash', 'timeline.mpd');
  ff('-i', 'clip.mp4', '-map', '0', '-c', 'copy', '-seg_duration', '2', '-use_timeline', '0', '-init_seg_name', 'n-init-$RepresentationID$.m4s', '-media_seg_name', 'n-$RepresentationID$-$Number%05d$.m4s', '-f', 'dash', 'numbers.mpd');
  fs.writeFileSync(path.join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=640x360\nstream.m3u8\n');
  fs.writeFileSync(path.join(dir, 'split.m3u8'), '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",DEFAULT=YES,URI="sound.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="a"\npicture.m3u8\n');
}

const TYPES = {
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
};
export function serveFile(req, res, file, headers = {}) {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  const { size } = fs.statSync(file);
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  const start = m ? Number(m[1]) : 0;
  const end = m?.[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  res.writeHead(m ? 206 : 200, {
    'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}), ...headers,
  });
  return fs.createReadStream(file, { start, end }).pipe(res);
}

/** The site under /vidvault/, as on GitHub Pages, with the cloud addresses pointing at the stand-ins. */
export const serveSite = (endpoints, extra = {}) => listen((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (!pathname.startsWith('/vidvault/')) { res.writeHead(404); return res.end(); }
  const name = pathname.slice('/vidvault/'.length) || 'index.html';
  if (name === 'lib/endpoints.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(`export default ${JSON.stringify(endpoints)}`); }
  if (extra[name]) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(extra[name]); }
  return serveFile(req, res, path.join(repo, 'docs', path.normalize(name)));
});

/* ---------- stand-ins for the cloud services ---------- */

/** Answers like a server that allows browsers in, but only with the headers it lists. */
function cors(req, res, { allow, expose }) {
  if (!req.headers.origin) return false;
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
  if (expose) res.setHeader('Access-Control-Expose-Headers', expose);
  if (req.method !== 'OPTIONS') return false;
  res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE', 'Access-Control-Allow-Headers': allow });
  res.end();
  return true;
}

/** What a person does in MEGA itself: work(storage) gets their cloud drive, with put(folder, name, data). */
export async function inMega({ url, net }, work) {
  net.latest = true;
  const storage = await new Storage({ email: 'mock@test', password: 'mock', gateway: `${url}/`, keepalive: false }).ready.finally(() => { net.latest = false; });
  await work(Object.assign(storage, { put: (folder, name, data) => folder.upload({ name, size: data.length }, data).complete }));
}
export async function fakeMega() {
  const server = require('mega-mock')({ dataFolder: tmp('mega') });
  for (const [user, data] of Object.entries(require('mega-mock/cli/preloaded-users.json'))) server.state.loginData.set(user, data);
  // Like the real MEGA does for browsers: the list of files is an old copy, and what changed since comes from /sc.
  const [handle] = server.listeners('request');
  server.removeAllListeners('request');
  let latest = [];
  // mega-mock confirms an upload before it has written it, so under load a file could be read back empty.
  const writing = new Set();
  const nodeFs = require('fs');
  const createWriteStream = nodeFs.createWriteStream;
  nodeFs.createWriteStream = (...args) => {
    const stream = createWriteStream(...args);
    if (String(args[0]).includes('temp_')) { writing.add(stream); stream.on('close', () => writing.delete(stream)); }
    return stream;
  };
  const net = { delay: 0, addresses: 0, refuse: 0, latest: false }; // refuse: how many downloads to turn down, as for an old address; latest: give the list as it is
  server.on('request', async (req, res) => {
    if (net.delay) await new Promise((resolve) => { setTimeout(resolve, net.delay); });
    if (req.url.startsWith('/download')) {
      if (net.refuse > 0) { net.refuse--; res.writeHead(403, { 'Access-Control-Allow-Origin': '*' }); return res.end(); }
      return handle(req, res);
    }
    if (req.url.startsWith('/upload')) {
      const answer = res.end.bind(res);
      res.end = (...rest) => { Promise.all([...writing].map((stream) => new Promise((resolve) => { stream.on('close', resolve); }))).then(() => answer(...rest)); return res; };
      return handle(req, res);
    }
    if (req.url.startsWith('/sc')) {
      const answer = new URL(req.url, 'http://x').searchParams.get('sn') === 'old'
        ? { a: [...latest.flatMap((f) => [{ a: 't', t: { f: [f] } }]), ...(latest.length ? [{ a: 't', t: { f: [{ ...latest.at(-1), h: 'DELETED0' }] } }, { a: 'd', n: 'DELETED0' }] : [])], sn: 'new' }
        : { w: 'http://wait' };
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(answer));
    }
    const end = res.end.bind(res);
    res.end = (data, ...rest) => {
      let list;
      try { list = JSON.parse(data); } catch { /* not the answer to a request */ }
      if (typeof list?.[0]?.g === 'string') net.addresses++;
      if (!list?.[0]?.f || !list[0].ok || net.latest) return end(data, ...rest);
      latest = list[0].f.filter((f) => f.t < 2);
      list[0].f = list[0].f.filter((f) => f.t >= 2);
      const text = JSON.stringify([{ ...list[0], sn: 'old' }]);
      res.setHeader('Content-Length', Buffer.byteLength(text));
      return end(text);
    };
    if (!req.url.startsWith('/cs') || req.method !== 'POST') return handle(req, res);
    const body = await readBody(req);
    const [command] = JSON.parse(body);
    if (command.a !== 'm') return handle(Object.assign(Readable.from([body]), { headers: req.headers, method: req.method, url: req.url }), res);
    for (const { files } of server.state.users.values()) for (const f of files) if (f.h === command.n) f.p = command.t; // mega-mock cannot move files
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
    return end('[0]');
  });
  return { ...(await listen(server)), state: server.state, net };
}

const strict = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
/** Checks a presigned address the way S3 documents it, independently of the library that made it. */
function signatureOk(req, url) {
  const q = url.searchParams;
  const [id, date, region, service, end] = (q.get('X-Amz-Credential') ?? '').split('/');
  if (id !== 'good-key' || Number(q.get('X-Amz-Expires')) > 604800) return false;
  const params = [...q].filter(([k]) => k !== 'X-Amz-Signature').map(([k, v]) => [strict(k), strict(v)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((p) => p.join('=')).join('&');
  const canonical = [req.method, url.pathname.split('/').map((s) => strict(decodeURIComponent(s))).join('/'), params, `host:${req.headers.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const text = ['AWS4-HMAC-SHA256', q.get('X-Amz-Date'), [date, region, service, end].join('/'), crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
  const key = [date, region, service, 'aws4_request'].reduce(hmac, 'AWS4good-secret');
  return hmac(key, text).toString('hex') === q.get('X-Amz-Signature');
}

/** Just enough of the S3 protocol. */
export async function fakeS3() {
  const objects = new Map();
  const uploads = new Map();
  let full = false;
  const s = await listen(async (req, res) => {
    if (cors(req, res, { allow: 'content-type,range', expose: 'ETag' })) return undefined;
    const url = new URL(req.url, 'http://x');
    const [, bucket, ...rest] = url.pathname.split('/').map(decodeURIComponent);
    const key = rest.join('/');
    const body = await readBody(req);
    const fail = (status, code, message) => { res.writeHead(status); res.end(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`); };
    if (!signatureOk(req, url)) return fail(403, 'SignatureDoesNotMatch', 'Bad signature');
    if (bucket !== 'films') return fail(404, 'NoSuchBucket', 'No bucket');
    if (full && ['PUT', 'POST'].includes(req.method)) return fail(400, 'QuotaExceeded', 'Bucket is full');
    const q = url.searchParams;
    if (req.method === 'GET' && q.has('list-type')) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(q.get('prefix'))).sort();
      const from = Number(q.get('continuation-token') ?? 0);
      const page = keys.slice(from, from + 3); // tiny pages, so paging is always tested
      return res.end(`<ListBucketResult>${page.map((k) => `<Contents><Key>${encodeURIComponent(k).replace(/%20/g, '+')}</Key><Size>${objects.get(k).data.length}</Size></Contents>`).join('')}${from + 3 < keys.length ? `<NextContinuationToken>${from + 3}</NextContinuationToken>` : ''}</ListBucketResult>`);
    }
    if (req.method === 'POST' && q.has('uploads')) { const id = `u${uploads.size}`; uploads.set(id, []); return res.end(`<R><UploadId>${id}</UploadId></R>`); }
    if (req.method === 'PUT') {
      if (q.has('partNumber')) uploads.get(q.get('uploadId'))[q.get('partNumber') - 1] = body; else objects.set(key, { data: body, type: req.headers['content-type'] });
      res.setHeader('ETag', '"e"'); return res.end();
    }
    if (req.method === 'POST') { objects.set(key, { data: Buffer.concat(uploads.get(q.get('uploadId'))) }); return res.end('<R/>'); }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    if (!objects.has(key)) return fail(404, 'NoSuchKey', 'Gone');
    const { data, type } = objects.get(key);
    const [, a, b] = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '') ?? [];
    const slice = a ? data.subarray(Number(a), b ? Number(b) + 1 : undefined) : data;
    res.writeHead(a ? 206 : 200, { 'Content-Length': slice.length, 'Content-Type': type ?? 'video/mp4', 'Accept-Ranges': 'bytes', ...(a && { 'Content-Range': `bytes ${a}-${Number(a) + slice.length - 1}/${data.length}` }) });
    return res.end(slice);
  });
  return { ...s, objects, setFull: (v) => { full = v; }, account: { type: 's3', config: { endpoint: s.url, bucket: 'films', accessKeyId: 'good-key', secretAccessKey: 'good-secret' } } };
}

/**
 * Dropbox sign-in and the calls the driver uses. ranges: whether browsers may read parts of a file through the API; without
 * that only temporary links work. loseAnswer: an uploaded piece arrives, but its answer does not.
 */
export async function fakeDropbox() {
  const files = new Map(); // id -> { name, data }
  const sessions = new Map();
  const challenges = new Map();
  let n = 0;
  const state = { ranges: true, loseAnswer: false, expire: false, links: 0 };
  const s = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!state.ranges && url.pathname.endsWith('/files/download') && (req.headers.range || /range/.test(req.headers['access-control-request-headers'] ?? ''))) { res.writeHead(400); return res.end(); } // without the headers browsers want
    if (cors(req, res, { allow: 'authorization,content-type,dropbox-api-arg,range' })) return undefined;
    const body = await readBody(req);
    const json = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    const fail = (summary, error = {}) => json({ error_summary: `${summary}/..`, error }, 409);
    const part = (data) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '') ?? [];
      const slice = a ? data.subarray(Number(a), Number(b) + 1) : data;
      res.writeHead(a ? 206 : 200, { 'Content-Length': slice.length, 'Content-Type': 'application/octet-stream' });
      return res.end(slice);
    };
    if (url.pathname === '/auth') { // the person agrees at once
      const code = `code${++n}`;
      challenges.set(code, url.searchParams);
      res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri')}?${new URLSearchParams({ state: url.searchParams.get('state'), code })}` });
      return res.end();
    }
    if (url.pathname === '/oauth2/token') {
      const p = new URLSearchParams(body.toString());
      if (p.get('client_id') !== 'dropkey') return json({ error: 'invalid_client: Invalid client_id' }, 400);
      if (p.get('grant_type') === 'refresh_token') return p.get('refresh_token') === 'drop-refresh' ? json({ access_token: 'drop-access', expires_in: 14400 }) : json({ error: 'invalid_grant' }, 400);
      const asked = challenges.get(p.get('code'));
      if (asked?.get('code_challenge') !== crypto.createHash('sha256').update(p.get('code_verifier')).digest('base64url') || asked.get('redirect_uri') !== p.get('redirect_uri') || asked.get('token_access_type') !== 'offline') return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: 'drop-access', expires_in: 14400, refresh_token: 'drop-refresh' });
    }
    if (url.pathname.startsWith('/link/')) return part(files.get(url.pathname.slice(6)).data);
    if (req.headers.authorization !== 'Bearer drop-access' || state.expire) { state.expire = false; return json({ error_summary: 'expired_access_token/', error: { '.tag': 'expired_access_token' } }, 401); }
    const route = url.pathname.replace('/2/', '');
    const content = req.headers['dropbox-api-arg'];
    assert.ok(!content || /^[\x20-\x7e]*$/.test(content), 'header with other than ASCII');
    const args = content ? JSON.parse(content) : body.length ? JSON.parse(body) : null;
    const find = (id) => files.get(id);
    const commit = ({ path: where, mode }, data) => {
      assert.ok(where.startsWith('/') && mode === 'overwrite');
      if (/[\u{10000}-\u{10ffff}]/u.test(where)) return fail('path/malformed_path');
      const name = where.slice(1);
      const id = [...files].find(([, f]) => f.name.toLowerCase() === name.toLowerCase())?.[0] ?? `id:drop${++n}`;
      files.set(id, { name, data });
      return json({ id, name, size: data.length });
    };
    const page = (from) => ({ entries: [...files].slice(from, from + 3).map(([id, f]) => ({ '.tag': 'file', id, name: f.name, size: f.data.length })).concat(from ? [] : [{ '.tag': 'folder', id: 'id:folder', name: 'Other' }]), cursor: String(from + 3), has_more: files.size > from + 3 });
    if (route === 'users/get_space_usage') { assert.equal(body.length, 0); return json({ used: 1000, allocation: { '.tag': 'individual', allocated: 2 * 1024 ** 3 } }); }
    if (route === 'files/list_folder') { assert.equal(args.path, ''); return json(page(0)); }
    if (route === 'files/list_folder/continue') return json(page(Number(args.cursor)));
    if (route === 'files/upload') return commit(args, body);
    if (route === 'files/upload_session/start') { const id = `up${++n}`; sessions.set(id, body); return json({ session_id: id }); }
    if (route.startsWith('files/upload_session/')) {
      const { session_id: id, offset } = args.cursor;
      const have = sessions.get(id);
      if (offset !== have.length) return fail('incorrect_offset', { '.tag': 'incorrect_offset', correct_offset: have.length });
      const data = Buffer.concat([have, body]);
      if (route.endsWith('finish')) return commit(args.commit, data);
      sessions.set(id, data);
      if (state.loseAnswer) { state.loseAnswer = false; return res.destroy(); }
      return json(null);
    }
    if (!find(args.path)) return fail(route === 'files/delete_v2' ? 'path_lookup/not_found' : 'path/not_found');
    if (route === 'files/delete_v2') { files.delete(args.path); return json({}); }
    if (route === 'files/get_temporary_link') { state.links++; return json({ link: `${s.url}/link/${args.path}` }); }
    if (route === 'files/download') return part(find(args.path).data);
    return json({}, 404);
  });
  return { ...s, files, state, account: { type: 'dropbox', config: { clientId: 'dropkey', refreshToken: 'drop-refresh' } }, endpoints: { dropboxAuth: `${s.url}/auth`, dropboxApi: s.url, dropboxContent: s.url } };
}

/** Google sign-in plus the Drive calls the driver uses. Keeps only part of each first piece, to test resuming. */
export async function fakeGoogle() {
  const files = new Map();
  const sessions = new Map();
  const challenges = new Map();
  let n = 0;
  let expireOnce = false;
  const s = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (cors(req, res, { allow: 'authorization,content-type,range,content-range,x-upload-content-type,x-upload-content-length', expose: 'Location,Range' })) return undefined;
    const body = await readBody(req);
    const json = (data, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
    if (url.pathname === '/auth') { // the person agrees at once
      const code = `code${++n}`;
      challenges.set(code, url.searchParams);
      res.writeHead(302, { Location: `${url.searchParams.get('redirect_uri')}?${new URLSearchParams({ state: url.searchParams.get('state'), code, scope: 'x' })}` });
      return res.end();
    }
    if (url.pathname === '/token') {
      const p = new URLSearchParams(body.toString());
      if (p.get('client_secret') !== 'shh') return json({ error: 'invalid_client' }, 401);
      if (p.get('grant_type') === 'refresh_token') return p.get('refresh_token') === 'refresh' ? json({ access_token: 'access', expires_in: 3600 }) : json({ error: 'invalid_grant' }, 400);
      const asked = challenges.get(p.get('code'));
      if (asked?.get('code_challenge') !== crypto.createHash('sha256').update(p.get('code_verifier')).digest('base64url') || asked.get('redirect_uri') !== p.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: 'access', expires_in: 3600, refresh_token: 'refresh' });
    }
    if (req.headers.authorization !== 'Bearer access') return json({ error: { message: 'no token' } }, 401);
    if (expireOnce) { expireOnce = false; return json({ error: { message: 'expired' } }, 401); }
    if (url.pathname === '/drive/v3/about') return json({ storageQuota: { limit: String(15 * 1024 ** 3), usage: '1000' } });
    const upload = /^\/upload\/drive\/v3\/files(?:\/(.+))?$/.exec(url.pathname);
    if (upload) { const id = upload[1] ?? `file${++n}`; sessions.set(id, { meta: { ...files.get(id), ...JSON.parse(body) }, data: Buffer.alloc(0) }); return json({}, 200, { Location: `${s.url}/session/${id}` }); }
    if (url.pathname.startsWith('/session/')) {
      const id = url.pathname.slice(9); const up = sessions.get(id);
      const [, from, , size] = /bytes (\d+)-(\d+)\/(\d+)/.exec(req.headers['content-range']).map(Number);
      up.data = Buffer.concat([up.data.subarray(0, from), from === 0 ? body.subarray(0, 262144) : body]);
      if (up.data.length < size) return json({}, 308, { Range: `bytes=0-${up.data.length - 1}` });
      files.set(id, { ...up.meta, data: up.data }); return json({ id });
    }
    if (url.pathname === '/drive/v3/files') {
      if (req.method === 'POST') { const id = `folder${++n}`; files.set(id, { folder: true, ...JSON.parse(body) }); return json({ id }); }
      const parent = /^'(.+)' in parents/.exec(url.searchParams.get('q'))?.[1];
      return json({ files: [...files].filter(([, f]) => (parent ? f.parents?.includes(parent) : f.folder)).map(([id, f]) => ({ id, name: f.name, size: String(f.data?.length ?? 0) })) });
    }
    const id = url.pathname.split('/').at(-1);
    if (!files.has(id)) return json({ error: { message: 'File not found' } }, 404);
    if (req.method === 'DELETE') { files.delete(id); res.writeHead(204); return res.end(); }
    const { data } = files.get(id);
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '') ?? [];
    const slice = a ? data.subarray(Number(a), Number(b) + 1) : data;
    res.writeHead(a ? 206 : 200, { 'Content-Length': slice.length }); return res.end(slice);
  });
  return {
    ...s, files, expire: () => { expireOnce = true; }, account: { type: 'gdrive', config: { clientId: 'c', clientSecret: 'shh', refreshToken: 'refresh' } },
    endpoints: { googleAuth: `${s.url}/auth`, googleToken: `${s.url}/token`, googleApi: s.url },
  };
}

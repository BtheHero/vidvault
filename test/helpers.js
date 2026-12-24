import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadConfig } from '../server/config.js';
import { buildApp } from '../server/app.js';

const require = createRequire(import.meta.url);

const made = [];
export const tmp = (name) => { made.push(fs.mkdtempSync(path.join(os.tmpdir(), `vidvault-${name}-`))); return made.at(-1); };
process.on('exit', () => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

export async function listen(handler) {
  const server = typeof handler === 'function' ? http.createServer(handler) : handler;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

export const readBody = async (req) => { const parts = []; for await (const c of req) parts.push(c); return Buffer.concat(parts); };

/** Small sample files: mp4 without fast start, mkv with HEVC, HLS playlist, webm. */
export function makeSamples(dir) {
  const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: dir });
  const src = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6'];
  ff(...src, '-c:v', 'libx264', '-b:v', '2M', '-minrate', '2M', '-maxrate', '2M', '-bufsize', '2M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', 'clip.mp4');
  ff('-i', 'clip.mp4', '-c:v', 'mpeg4', '-c:a', 'ac3', '-t', '2', 'old.mkv');
  ff('-i', 'clip.mp4', '-c', 'copy', '-hls_time', '2', '-hls_list_size', '0', 'stream.m3u8');
  fs.writeFileSync(path.join(dir, 'master.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2200000,RESOLUTION=640x360\nstream.m3u8\n');
}

export const TYPES = { '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.html': 'text/html', '.webm': 'video/webm' };

export function serveFile(req, res, file, headers = {}) {
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  const { size } = fs.statSync(file);
  const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  const start = m ? Number(m[1]) : 0;
  const end = m?.[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  res.writeHead(m ? 206 : 200, {
    'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
    ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}), ...headers,
  });
  fs.createReadStream(file, { start, end }).pipe(res);
}

export async function startApp(overrides = {}) {
  const config = loadConfig({ dataDir: tmp('data'), password: 'test-pass', logger: false, allowPrivateUrls: true, ...overrides });
  const app = await buildApp(config);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"test-pass"}' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (method, url, json, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { Cookie: cookie, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: json && JSON.stringify(json), redirect: 'manual' });
    const data = await res.json().catch(() => null);
    return { status: res.status, data, headers: res.headers };
  };
  const finish = async (job) => {
    for (;;) {
      const { data } = await call('GET', `/api/jobs/${job.id}`);
      if (!['queued', 'running'].includes(data.status)) return data;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const bytes = async (id, range) => {
    const res = await fetch(`${base}/api/videos/${id}/stream`, { headers: { Cookie: cookie, ...(range ? { Range: range } : {}) } });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  };
  return { app, base, config, cookie, call, finish, bytes };
}

/* ---------- stand-ins for the cloud services ---------- */

export async function fakeMega() {
  const dataFolder = tmp('mega');
  const server = require('mega-mock')({ dataFolder });
  for (const [user, data] of Object.entries(require('mega-mock/cli/preloaded-users.json'))) server.state.loginData.set(user, data);
  return listen(server);
}

/** Just enough of the S3 protocol, including multipart uploads and signature presence. */
export async function fakeS3() {
  const objects = new Map();
  const uploads = new Map();
  let failWrites = false;
  const s = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const [, bucket, ...rest] = decodeURIComponent(url.pathname).split('/');
    const key = rest.join('/');
    const body = await readBody(req);
    if (!req.headers.authorization?.includes('Credential=good-key/')) { res.writeHead(403); return res.end(); }
    if (bucket !== 'films') { res.writeHead(404); return res.end(); }
    if (failWrites && ['PUT', 'POST'].includes(req.method)) { res.writeHead(507); return res.end('<Error><Code>QuotaExceeded</Code><Message>Bucket is full</Message></Error>'); }
    if (req.method === 'HEAD') return res.end();
    if (req.method === 'POST' && url.searchParams.has('uploads')) { uploads.set('u1', []); return res.end('<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>'); }
    if (req.method === 'PUT') {
      const part = url.searchParams.get('partNumber');
      if (part) uploads.get('u1')[part - 1] = body; else objects.set(key, body);
      res.setHeader('ETag', '"e"'); return res.end();
    }
    if (req.method === 'POST') { objects.set(key, Buffer.concat(uploads.get('u1'))); return res.end('<CompleteMultipartUploadResult><ETag>"e"</ETag></CompleteMultipartUploadResult>'); }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    if (!objects.has(key)) { res.writeHead(404); return res.end('<Error><Code>NoSuchKey</Code><Message>Gone</Message></Error>'); }
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
    const slice = objects.get(key).subarray(Number(a), Number(b) + 1);
    res.writeHead(206, { 'Content-Length': slice.length }); res.end(slice);
  });
  return { ...s, objects, setFull: (v) => { failWrites = v; } };
}

/** Google's token endpoint plus the Drive calls the driver uses. Uploads keep only part of the first chunk to test resuming. */
export async function fakeGoogle() {
  const files = new Map();
  const sessions = new Map();
  let n = 0;
  let expireOnce = false;
  const s = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readBody(req);
    const json = (data, status = 200, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
    if (url.pathname === '/token') {
      const p = new URLSearchParams(body.toString());
      if (p.get('client_secret') !== 'shh') return json({ error: 'invalid_client' }, 401);
      return json({ access_token: 'access', expires_in: 3600, ...(p.get('grant_type') === 'authorization_code' ? { refresh_token: 'refresh' } : {}) });
    }
    if (req.headers.authorization !== 'Bearer access') return json({ error: { message: 'no token' } }, 401);
    if (expireOnce) { expireOnce = false; return json({ error: { message: 'expired' } }, 401); }
    if (url.pathname === '/drive/v3/about') return json({ user: {}, storageQuota: { limit: String(15 * 1024 ** 3), usage: '1000' } });
    if (url.pathname === '/drive/v3/files' && req.method === 'POST') { const id = `folder${++n}`; files.set(id, { folder: true, ...JSON.parse(body) }); return json({ id }); }
    if (url.pathname === '/upload/drive/v3/files') { const id = `file${++n}`; sessions.set(id, { meta: JSON.parse(body), data: Buffer.alloc(0) }); return json({}, 200, { Location: `${s.url}/session/${id}` }); }
    if (url.pathname.startsWith('/session/')) {
      const id = url.pathname.slice(9); const up = sessions.get(id);
      const [, from, , size] = /bytes (\d+)-(\d+)\/(\d+)/.exec(req.headers['content-range']).map(Number);
      const keep = from === 0 ? body.subarray(0, 262144) : body;
      up.data = Buffer.concat([up.data.subarray(0, from), keep]);
      if (up.data.length < size) return json({}, 308, { Range: `bytes=0-${up.data.length - 1}` });
      files.set(id, { ...up.meta, data: up.data }); return json({ id });
    }
    const id = url.pathname.split('/').at(-1);
    if (req.method === 'DELETE') { files.delete(id); res.writeHead(204); return res.end(); }
    if (!files.has(id)) return json({ error: { message: 'File not found' } }, 404);
    if (url.searchParams.get('alt') !== 'media') return json({ id, trashed: false });
    const [, a, b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
    const slice = files.get(id).data.subarray(Number(a), Number(b) + 1);
    res.writeHead(206, { 'Content-Length': slice.length }); res.end(slice);
  });
  return { ...s, files, expire: () => { expireOnce = true; } };
}

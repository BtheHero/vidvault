import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { openDb } from './db.js';
import { createVault, randomId } from './crypto.js';
import { setupAuth } from './auth.js';
import { createStorages, remoteName } from './storage/index.js';
import { gdriveAuthUrl, gdriveExchangeCode } from './storage/gdrive.js';
import { megaLogin } from './storage/mega.js';
import { createJobs } from './jobs.js';
import { parseHttpUrl } from './net.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const SORTS = {
  newest: 'v.created_at DESC', oldest: 'v.created_at', title: 'v.title COLLATE NOCASE', longest: 'v.duration DESC', largest: 'v.size DESC',
};
const token = { config: { token: true } };
const str = (max, extra = {}) => ({ type: 'string', maxLength: max, ...extra });
const body = (properties, required = []) => ({ schema: { body: { type: 'object', properties, required, additionalProperties: false } } });
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export async function buildApp(config) {
  const app = Fastify({ logger: config.logger && { level: 'warn', redact: ['req.headers.authorization', 'req.headers.cookie'] }, trustProxy: config.trustProxy, bodyLimit: 4 * 1024 * 1024, forceCloseConnections: true });
  const db = openDb(config.dataDir);
  const vault = createVault(config.dataDir);
  const storages = createStorages({ db, vault, config });
  const jobs = createJobs({ db, vault, config, storages, log: app.log });

  await app.register(cookie);
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  });
  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) req.log.error(err);
    if (!reply.raw.headersSent) reply.code(status).send({ error: err.message });
  });
  // Uploaded chunks go straight to disk instead of memory.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

  setupAuth(app, { db, config });

  /* ---------- videos ---------- */

  const findVideo = (id) => db.get('SELECT * FROM videos WHERE id = ?', id) ?? (() => { throw fail(404, 'Video not found.'); })();
  const copiesOf = (id) => db.all(`SELECT c.id, c.account_id AS accountId, a.name, a.type FROM copies c
    JOIN accounts a ON a.id = c.account_id WHERE c.video_id = ? ORDER BY c.created_at`, id);
  const viewVideo = (v) => ({
    id: v.id, title: v.title, description: v.description, pageUrl: v.page_url, site: v.site, tags: JSON.parse(v.tags),
    favorite: Boolean(v.favorite), duration: v.duration, width: v.width, height: v.height, size: v.size, createdAt: v.created_at, copies: copiesOf(v.id),
  });

  app.get('/api/videos', async (req) => {
    const { q, tag, account, favorite, sort = 'newest' } = req.query;
    const limit = Math.min(Number(req.query.limit) || 60, 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const where = [];
    const args = [];
    for (const word of (q ?? '').split(/\s+/).filter(Boolean).slice(0, 10)) {
      const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
      where.push("(v.title LIKE ? ESCAPE '\\' OR v.site LIKE ? ESCAPE '\\' OR v.tags LIKE ? ESCAPE '\\')");
      args.push(like, like, like);
    }
    if (tag) { where.push('EXISTS (SELECT 1 FROM json_each(v.tags) WHERE value = ?)'); args.push(tag); }
    if (account) { where.push('EXISTS (SELECT 1 FROM copies WHERE video_id = v.id AND account_id = ?)'); args.push(account); }
    if (favorite) where.push('v.favorite = 1');
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const { total } = db.get(`SELECT COUNT(*) AS total FROM videos v ${filter}`, ...args);
    const rows = db.all(`SELECT v.* FROM videos v ${filter} ORDER BY ${Object.hasOwn(SORTS, sort) ? SORTS[sort] : SORTS.newest}, v.rowid DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
    return { total, videos: rows.map(viewVideo) };
  });
  app.get('/api/tags', async () => db.all('SELECT value AS name, COUNT(*) AS count FROM videos, json_each(videos.tags) GROUP BY value ORDER BY count DESC, value'));
  app.get('/api/videos/:id', async (req) => viewVideo(findVideo(req.params.id)));

  app.patch('/api/videos/:id', body({
    title: str(300, { minLength: 1 }), description: str(5000), favorite: { type: 'boolean' },
    tags: { type: 'array', maxItems: 50, items: str(50, { minLength: 1 }) },
  }), async (req) => {
    const video = findVideo(req.params.id);
    const next = { ...video, ...req.body };
    const tags = req.body.tags ? JSON.stringify([...new Set(req.body.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))]) : video.tags;
    db.run('UPDATE videos SET title = ?, description = ?, favorite = ?, tags = ? WHERE id = ?', next.title, next.description, Number(next.favorite), tags, video.id);
    return viewVideo(findVideo(video.id));
  });

  app.delete('/api/videos/:id', async (req) => {
    const video = findVideo(req.params.id);
    const stuck = [];
    for (const copy of db.all('SELECT * FROM copies WHERE video_id = ?', video.id)) {
      try {
        await storages.erase(copy);
        db.run('DELETE FROM copies WHERE id = ?', copy.id);
      } catch (err) {
        stuck.push(`${db.get('SELECT name FROM accounts WHERE id = ?', copy.account_id).name} (${err.message})`);
      }
    }
    // Keep the entry if any file is left, so it can be retried rather than silently orphaned.
    if (stuck.length) throw fail(502, `Could not delete the file from ${stuck.join(', ')}. Try again later.`);
    db.run('DELETE FROM videos WHERE id = ?', video.id);
    await fs.promises.rm(path.join(config.thumbDir, `${video.id}.jpg`), { force: true });
    return { ok: true };
  });

  app.get('/api/videos/:id/thumb', async (req, reply) => {
    const { id } = findVideo(req.params.id);
    const file = path.join(config.thumbDir, `${id}.jpg`);
    if (!fs.existsSync(file)) return reply.code(404).send({ error: 'No thumbnail.' });
    return reply.type('image/jpeg').header('Cache-Control', 'private, max-age=604800').send(fs.createReadStream(file));
  });

  app.get('/api/videos/:id/stream', async (req, reply) => {
    const video = findVideo(req.params.id);
    let start = 0;
    let end = video.size - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), end);
      } else start = Math.max(0, video.size - Number(range[2]));
      if (start > end) return reply.code(416).header('Content-Range', `bytes */${video.size}`).send();
      reply.code(206).header('Content-Range', `bytes ${start}-${end}/${video.size}`);
    }
    reply.header('Accept-Ranges', 'bytes').header('Content-Length', end - start + 1).header('Cache-Control', 'private, max-age=3600').type(video.mime);
    if (req.query.download) reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(remoteName(video.title, video.ext)).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`);
    if (req.method === 'HEAD') return reply.send();
    const controller = new AbortController();
    reply.raw.on('close', () => controller.abort());
    const { stream } = await jobs.openVideo(video, { start, end, signal: controller.signal });
    reply.raw.on('close', () => stream.destroy());
    stream.on('error', (err) => { if (!controller.signal.aborted) req.log.warn({ err: err.message }, 'stream interrupted'); });
    return reply.send(stream);
  });

  app.post('/api/videos/:id/copies', body({ accountId: str(50), moveFrom: str(50) }, ['accountId']), async (req) => {
    const video = findVideo(req.params.id);
    if (copiesOf(video.id).some((c) => c.accountId === req.body.accountId)) throw fail(409, 'That storage already has this video.');
    storages.driver(req.body.accountId);
    return jobs.add('copy', video.title, req.body, video.id);
  });
  app.delete('/api/videos/:id/copies/:copyId', async (req) => {
    const copies = db.all('SELECT * FROM copies WHERE video_id = ?', req.params.id);
    const copy = copies.find((c) => c.id === req.params.copyId) ?? (() => { throw fail(404, 'Copy not found.'); })();
    if (copies.length === 1) throw fail(409, 'This is the only copy. Delete the video instead.');
    await storages.erase(copy);
    db.run('DELETE FROM copies WHERE id = ?', copy.id);
    return { ok: true };
  });

  /* ---------- importing ---------- */

  const saveOptions = {
    title: str(300), pageUrl: str(4000), accountId: str(50), tags: { type: 'array', maxItems: 50, items: str(50) },
  };
  const cookieSchema = {
    type: 'array', maxItems: 1000, items: {
      type: 'object', required: ['name', 'value', 'domain', 'path'], properties: {
        name: str(4096), value: str(8192), domain: str(255), path: str(2048), secure: { type: 'boolean' },
        httpOnly: { type: 'boolean' }, hostOnly: { type: 'boolean' }, expirationDate: { type: ['number', 'null'] },
      },
    },
  };

  app.get('/api/ping', token, async () => ({ app: 'vidvault', accounts: db.all('SELECT id, name, type FROM accounts ORDER BY created_at') }));

  app.post('/api/import', {
    ...token,
    ...body({
      ...saveOptions, pageTitle: str(300), cookies: cookieSchema, userAgent: str(500),
      candidates: {
        type: 'array', minItems: 1, maxItems: 10, items: {
          type: 'object', required: ['mode', 'url'], properties: {
            mode: { enum: ['auto', 'direct', 'stream', 'site', 'page'] }, url: str(8000), referer: str(4000),
          },
        },
      },
    }, ['candidates']),
  }, async (req) => {
    for (const candidate of req.body.candidates) parseHttpUrl(candidate.url);
    if (req.body.pageUrl) parseHttpUrl(req.body.pageUrl);
    return jobs.add('import', req.body.title || req.body.pageTitle || req.body.candidates[0].url, req.body);
  });

  // Files arrive in pieces so that large ones survive proxies and flaky connections.
  const uploadPath = (id) => {
    if (!/^[\w-]{8,40}$/.test(id)) throw fail(404, 'Upload not found.');
    return path.join(config.tmpDir, `upload-${id}`);
  };
  app.post('/api/uploads', token, async () => {
    const id = randomId();
    await fs.promises.writeFile(uploadPath(id), '');
    return { id };
  });
  app.put('/api/uploads/:id', { ...token, bodyLimit: 64 * 1024 * 1024 }, async (req) => {
    const file = uploadPath(req.params.id);
    const offset = Number(req.query.offset);
    const { size } = await fs.promises.stat(file).catch(() => { throw fail(404, 'Upload not found.'); });
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw fail(409, `Expected the piece at ${size}.`);
    if (offset >= config.maxBytes) throw fail(413, 'The file is over the size limit.');
    await fs.promises.truncate(file, offset); // drops the tail of a piece that was cut off
    await pipeline(req.body, fs.createWriteStream(file, { flags: 'a' }));
    return { size: (await fs.promises.stat(file)).size };
  });
  app.post('/api/uploads/:id/complete', { ...token, ...body(saveOptions, ['title']) }, async (req) => {
    const file = uploadPath(req.params.id);
    if (!(await fs.promises.stat(file).catch(() => null))?.size) throw fail(400, 'The file is empty.');
    if (req.body.pageUrl) parseHttpUrl(req.body.pageUrl);
    return jobs.add('import', req.body.title, { ...req.body, uploadPath: file });
  });

  app.get('/api/jobs', token, async () => jobs.list());
  app.get('/api/jobs/:id', token, async (req) => jobs.get(req.params.id) ?? (() => { throw fail(404, 'Not found.'); })());
  app.post('/api/jobs/:id/retry', async (req) => {
    if (!jobs.retry(req.params.id)) throw fail(409, 'This one cannot be retried.');
    return { ok: true };
  });
  app.post('/api/jobs/:id/cancel', async (req) => { jobs.cancel(req.params.id); return { ok: true }; });
  app.delete('/api/jobs', async () => { jobs.clear(); return { ok: true }; });

  /* ---------- storage accounts ---------- */

  const name = str(60, { minLength: 1 });
  const limitBytes = { type: ['integer', 'null'], minimum: 1 };
  const redirectUri = `${config.publicUrl}/api/oauth/gdrive/callback`;
  const pendingOauth = new Map();

  app.get('/api/accounts', async (req) => storages.list({ fresh: Boolean(req.query.fresh) }));
  app.patch('/api/accounts/:id', body({ name, limitBytes }), async (req) => {
    const row = db.get('SELECT * FROM accounts WHERE id = ?', req.params.id) ?? (() => { throw fail(404, 'Storage account not found.'); })();
    db.run('UPDATE accounts SET name = ?, limit_bytes = ? WHERE id = ?',
      req.body.name ?? row.name, req.body.limitBytes === undefined ? row.limit_bytes : req.body.limitBytes, row.id);
    return { ok: true };
  });
  app.delete('/api/accounts/:id', async (req) => {
    // Files stay in the cloud; only the gallery entries that have no other copy go.
    const orphans = db.all('SELECT video_id AS id FROM copies GROUP BY video_id HAVING COUNT(*) = 1 AND MAX(account_id) = ?', req.params.id);
    if (orphans.length && req.query.force !== '1') throw fail(409, `${orphans.length} videos are only stored here.`);
    for (const { id } of orphans) {
      db.run('DELETE FROM videos WHERE id = ?', id);
      await fs.promises.rm(path.join(config.thumbDir, `${id}.jpg`), { force: true });
    }
    storages.remove(req.params.id);
    return { ok: true };
  });

  async function connect(type, { name, limitBytes, reconnect }, driverConfig) {
    if (!reconnect) return { id: await storages.add({ type, name, driverConfig, limitBytes }) };
    const row = db.get('SELECT * FROM accounts WHERE id = ? AND type = ?', reconnect, type);
    if (!row) throw fail(404, 'Storage account not found.');
    await storages.reconnect(row.id, driverConfig);
    return { id: row.id };
  }
  const explain = (err) => { throw err.statusCode && err.statusCode < 500 ? err : fail(400, err.message); };

  app.post('/api/accounts/mega', body({ name, limitBytes, reconnect: str(50), email: str(300), password: str(500), code: str(10) }, ['name', 'email', 'password']),
    async (req) => {
      const { email, password, code } = req.body;
      return megaLogin({ email, password, code }).then((c) => connect('mega', req.body, c)).catch(explain);
    });
  app.post('/api/accounts/s3', body({
    name, limitBytes, reconnect: str(50), endpoint: str(500), region: str(50), bucket: str(100, { minLength: 1 }),
    accessKeyId: str(300, { minLength: 1 }), secretAccessKey: str(300, { minLength: 1 }), prefix: str(200),
  }, ['name', 'bucket', 'accessKeyId', 'secretAccessKey']), async (req) => {
    const { endpoint, region, bucket, accessKeyId, secretAccessKey, prefix } = req.body;
    if (endpoint) parseHttpUrl(endpoint);
    return connect('s3', req.body, { endpoint, region, bucket, accessKeyId, secretAccessKey, prefix })
      .catch((err) => explain(err.name === 'NotFound' ? new Error('That bucket does not exist.') : err.$metadata?.httpStatusCode === 403 ? new Error('The storage service refused these keys.') : err));
  });
  app.get('/api/accounts/gdrive/redirect-uri', async () => ({ redirectUri }));
  app.post('/api/accounts/gdrive', body({
    name, limitBytes, reconnect: str(50), clientId: str(300, { minLength: 1 }), clientSecret: str(300, { minLength: 1 }),
  }, ['name', 'clientId', 'clientSecret']), async (req) => {
    const state = randomId(24);
    for (const [key, value] of pendingOauth) if (value.at < Date.now() - 600_000) pendingOauth.delete(key);
    pendingOauth.set(state, { ...req.body, at: Date.now() });
    return { url: gdriveAuthUrl({ clientId: req.body.clientId, redirectUri, state }) };
  });
  app.get('/api/oauth/gdrive/callback', async (req, reply) => {
    const pending = pendingOauth.get(req.query.state);
    pendingOauth.delete(req.query.state);
    const back = (error) => reply.redirect(`/#/storage${error ? `?error=${encodeURIComponent(error)}` : '?connected=1'}`);
    if (!pending) return back('That Google sign-in expired. Try again.');
    if (!req.query.code) return back('Google sign-in was cancelled.');
    try {
      const driverConfig = await gdriveExchangeCode({ ...pending, code: req.query.code, redirectUri });
      await connect('gdrive', pending, driverConfig);
      return back();
    } catch (err) {
      return back(err.message);
    }
  });

  await app.register(staticFiles, { root: PUBLIC_DIR, cacheControl: false, setHeaders: (reply, file) => reply.header('Cache-Control', file.endsWith('.woff2') ? 'public, max-age=31536000' : 'no-cache') });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Not found.' }));
  app.addHook('onClose', async () => { await jobs.stop(); storages.closeAll(); db.close(); });
  jobs.start();
  return app;
}

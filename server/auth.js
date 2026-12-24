import { hashPassword, randomId, safeEqual, sha256, verifyPassword } from './crypto.js';

const COOKIE = 'vidvault_session';
const SESSION_MS = 30 * 86_400_000;
const WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;

export function setupAuth(app, { db, config }) {
  if (!config.password && !db.setting('password')) {
    const generated = randomId(12);
    db.setting('password', hashPassword(generated));
    console.log(`\n  Your VidVault password is: ${generated}\n  It is shown only once. Set APP_PASSWORD to choose your own.\n`);
  }
  const passwordOk = (value) => (config.password ? safeEqual(value, config.password) : verifyPassword(value, db.setting('password')));
  const secure = config.publicUrl.startsWith('https:');
  const failures = new Map();

  const hasSession = (req) => {
    const token = req.cookies[COOKIE];
    return Boolean(token && db.get('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?', sha256(token), Date.now()));
  };

  // Every /api route needs a login unless it opts out with config.public.
  // Extension keys only work on routes marked config.token.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/') || req.routeOptions.config?.public) return;
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (bearer) {
      const row = db.get('SELECT id FROM tokens WHERE token_hash = ?', sha256(bearer));
      if (!row) return reply.code(401).send({ error: 'This extension key is not valid any more. Create a new one in VidVault.' });
      if (!req.routeOptions.config?.token) return reply.code(403).send({ error: 'Extension keys cannot do this.' });
      db.run('UPDATE tokens SET last_used_at = ? WHERE id = ?', Date.now(), row.id);
      return;
    }
    if (!hasSession(req)) return reply.code(401).send({ error: 'Please sign in.' });
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin) {
      let host = null;
      try { host = new URL(req.headers.origin).host; } catch { /* opaque origin */ }
      if (host !== req.headers.host && req.headers.origin !== new URL(config.publicUrl).origin) {
        return reply.code(403).send({ error: 'Request came from another site.' });
      }
    }
  });

  app.get('/api/session', { config: { public: true } }, async (req) => ({ signedIn: hasSession(req) }));

  app.post('/api/login', {
    config: { public: true },
    schema: { body: { type: 'object', required: ['password'], properties: { password: { type: 'string', maxLength: 500 } } } },
  }, async (req, reply) => {
    const now = Date.now();
    for (const [ip, entry] of failures) if (entry.since < now - WINDOW_MS) failures.delete(ip);
    const entry = failures.get(req.ip) ?? { since: now, count: 0 };
    if (entry.count >= MAX_FAILURES) return reply.code(429).send({ error: 'Too many attempts. Try again in 15 minutes.' });
    if (!passwordOk(req.body.password)) {
      failures.set(req.ip, { ...entry, count: entry.count + 1 });
      return reply.code(401).send({ error: 'That password is not right.' });
    }
    failures.delete(req.ip);
    const token = randomId(32);
    db.run('DELETE FROM sessions WHERE expires_at < ?', now);
    db.run('INSERT INTO sessions VALUES (?, ?)', sha256(token), now + SESSION_MS);
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: SESSION_MS / 1000 });
    return { ok: true };
  });

  app.post('/api/logout', async (req, reply) => {
    db.run('DELETE FROM sessions WHERE token_hash = ?', sha256(req.cookies[COOKIE] ?? ''));
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/tokens', async () => db.all('SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM tokens ORDER BY created_at DESC'));
  app.post('/api/tokens', {
    schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 100 } } } },
  }, async (req) => {
    const token = `vv_${randomId(32)}`;
    const id = randomId();
    db.run('INSERT INTO tokens (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)', id, req.body.name, sha256(token), Date.now());
    return { id, token };
  });
  app.delete('/api/tokens/:id', async (req) => {
    db.run('DELETE FROM tokens WHERE id = ?', req.params.id);
    return { ok: true };
  });
}

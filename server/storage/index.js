import path from 'node:path';
import { randomId } from '../crypto.js';
import { createLocal } from './local.js';
import { createS3 } from './s3.js';
import { createGdrive } from './gdrive.js';
import { createMega } from './mega.js';

/*
 * A driver is an object with:
 *   check()                                       throws if the account is unusable
 *   quota() -> { total, free }                    bytes, null when unknown
 *   put({ filePath, name, size, mime, onProgress, signal }) -> remoteId
 *   open(remoteId, { start, end, signal }) -> Readable   (end is inclusive)
 *   remove(remoteId)                              must succeed if already gone
 *   close()                                       optional
 * To add a service, write one of these and register it here.
 */
const DRIVERS = { local: createLocal, s3: createS3, gdrive: createGdrive, mega: createMega };
export const STORAGE_TYPES = Object.keys(DRIVERS);

const QUOTA_TTL = 5 * 60_000;

const timeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

export function createStorages({ db, vault, config }) {
  const live = new Map();
  const quotas = new Map();

  if (!db.setting('seeded')) {
    db.run('INSERT INTO accounts (id, type, name, config, created_at) VALUES (?, ?, ?, ?, ?)',
      randomId(), 'local', 'This server', vault.seal({ root: config.localDir }), Date.now());
    db.setting('seeded', '1');
  }

  function build(type, driverConfig, saveConfig = () => {}) {
    return DRIVERS[type](driverConfig, { saveConfig });
  }

  function driver(accountId) {
    if (live.has(accountId)) return live.get(accountId);
    const row = db.get('SELECT * FROM accounts WHERE id = ?', accountId);
    if (!row) throw Object.assign(new Error('Storage account not found'), { statusCode: 404 });
    const instance = build(row.type, vault.open(row.config), (next) =>
      db.run('UPDATE accounts SET config = ? WHERE id = ?', vault.seal(next), accountId));
    live.set(accountId, instance);
    return instance;
  }

  function forget(accountId) {
    live.get(accountId)?.close?.();
    live.delete(accountId);
    quotas.delete(accountId);
  }

  async function describe(row, { fresh = false } = {}) {
    const used = db.get('SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS videos FROM copies WHERE account_id = ?', row.id);
    let cached = quotas.get(row.id);
    if (fresh || !cached || cached.at < Date.now() - QUOTA_TTL) {
      try {
        const quota = await timeout(driver(row.id).quota(), 20_000, 'No answer from this service');
        cached = { at: Date.now(), quota, error: null };
      } catch (err) {
        // Retry failed accounts sooner than healthy ones.
        cached = { at: Date.now() - QUOTA_TTL + 30_000, quota: { total: null, free: null }, error: err.message };
      }
      quotas.set(row.id, cached);
    }
    let { total, free } = cached.quota;
    if (row.limit_bytes) {
      const room = Math.max(0, row.limit_bytes - used.bytes);
      total = total === null ? row.limit_bytes : Math.min(total, row.limit_bytes);
      free = free === null ? room : Math.min(free, room);
    }
    return {
      id: row.id, type: row.type, name: row.name, limitBytes: row.limit_bytes,
      usedBytes: used.bytes, videos: used.videos, total, free, error: cached.error,
    };
  }

  const list = (options) => Promise.all(db.all('SELECT * FROM accounts ORDER BY created_at').map((row) => describe(row, options)));

  return {
    driver, list,

    async add({ type, name, driverConfig, limitBytes = null }) {
      const probe = build(type, driverConfig);
      try {
        await timeout(probe.check(), 30_000, 'No answer from this service');
      } finally {
        await probe.close?.();
      }
      const id = randomId();
      db.run('INSERT INTO accounts (id, type, name, config, limit_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        id, type, name, vault.seal(driverConfig), limitBytes, Date.now());
      return id;
    },

    /** Replaces credentials after a session expires, keeping every video linked. */
    async reconnect(id, driverConfig) {
      const row = db.get('SELECT * FROM accounts WHERE id = ?', id);
      const merged = { ...vault.open(row.config), ...driverConfig };
      const probe = build(row.type, merged);
      try {
        await timeout(probe.check(), 30_000, 'No answer from this service');
      } finally {
        await probe.close?.();
      }
      db.run('UPDATE accounts SET config = ? WHERE id = ?', vault.seal(merged), id);
      forget(id);
    },

    remove(id) {
      forget(id);
      db.run('DELETE FROM accounts WHERE id = ?', id);
    },

    /**
     * Accounts to try for a new file, best first. A specific choice is used alone; "auto" ranks
     * cloud accounts by free space and falls back to the server's own disk.
     */
    async rank(accountId, size) {
      if (accountId && accountId !== 'auto') {
        driver(accountId);
        return [accountId];
      }
      const accounts = (await list({ fresh: true })).filter((a) => !a.error && (a.free === null || a.free > size));
      const weight = (a) => (a.type === 'local' ? 0 : 1);
      accounts.sort((a, b) => weight(b) - weight(a) || (b.free ?? 0) - (a.free ?? 0));
      if (!accounts.length) throw new Error('No storage account has room for this video.');
      return accounts.map((a) => a.id);
    },

    async store(accountId, file, videoId) {
      const remoteId = await driver(accountId).put(file);
      quotas.delete(accountId);
      return { id: randomId(), videoId, accountId, remoteId, size: file.size };
    },

    async erase(copy) {
      await driver(copy.account_id).remove(copy.remote_id);
      quotas.delete(copy.account_id);
    },

    closeAll() {
      for (const id of [...live.keys()]) forget(id);
    },
  };
}

/** A name that is safe on every service and still recognisable when browsing the cloud drive. */
export function remoteName(title, ext) {
  const base = title.normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${Array.from(path.basename(base) || 'video').slice(0, 60).join('')}.${ext}`;
}

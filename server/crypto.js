import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const randomId = (bytes = 9) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

export function safeEqual(a, b) {
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('base64url')}.${crypto.scryptSync(password, salt, 32).toString('base64url')}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split('.').map((part) => Buffer.from(part, 'base64url'));
  return crypto.timingSafeEqual(crypto.scryptSync(password, salt, 32), hash);
}

/** Encrypts storage credentials and site cookies at rest. Key: SECRET_KEY, else data/secret.key. */
export function createVault(dataDir) {
  let key;
  if (process.env.SECRET_KEY) {
    key = crypto.createHash('sha256').update(process.env.SECRET_KEY).digest();
  } else {
    const file = path.join(dataDir, 'secret.key');
    if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  }
  return {
    seal(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    open(sealed) {
      const raw = Buffer.from(sealed, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    },
  };
}

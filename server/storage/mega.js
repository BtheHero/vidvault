import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Storage } from 'megajs';

const FOLDER = 'VidVault';
const WINDOW = 4 * 1024 * 1024;

const baseOptions = () => ({
  keepalive: false,
  ...(process.env.MEGA_GATEWAY ? { gateway: process.env.MEGA_GATEWAY } : {}),
});

/** Signs in once and returns a reusable session, so neither password nor 2FA code is stored. */
export async function megaLogin({ email, password, code }) {
  const storage = new Storage({ ...baseOptions(), email, password, autoload: false, ...(code ? { secondFactorCode: code } : {}) });
  try {
    await storage.ready;
  } catch (err) {
    if (/ENOENT|EARGS|\(-9\)|\(-2\)/.test(err.message)) throw new Error('MEGA did not accept that email and password.');
    if (/EMFAREQUIRED|\(-26\)/.test(err.message)) throw new Error('This MEGA account uses two-factor authentication. Enter the 6-digit code.');
    throw new Error(`MEGA sign-in failed: ${err.message}`);
  }
  const { key, sid, name, user } = storage.toJSON();
  return { email, key, sid, name, user };
}

export function createMega(config) {
  let session = null;

  function connect() {
    session ??= (async () => {
      const storage = Storage.fromJSON({ ...config, options: { ...baseOptions(), email: config.email } });
      await storage.ready;
      await storage.reload(true);
      storage.status = 'ready'; // megajs leaves restored sessions marked as closed
      return storage;
    })().catch((err) => {
      session = null;
      if (/ESID|\(-15\)/.test(err.message)) throw new Error('The MEGA session has ended. Reconnect this account.');
      throw err;
    });
    return session;
  }

  async function find(remoteId) {
    let storage = await connect();
    if (!storage.files[remoteId]) {
      session = null; // the listing may be stale
      storage = await connect();
    }
    const file = storage.files[remoteId];
    if (!file) throw Object.assign(new Error('The file is no longer in this MEGA account.'), { status: 404 });
    return file;
  }

  return {
    async check() {
      await (await connect()).getAccountInfo();
    },
    async quota() {
      const info = await (await connect()).getAccountInfo();
      return { total: info.spaceTotal, free: Math.max(0, info.spaceTotal - info.spaceUsed) };
    },
    async put({ filePath, name, size, onProgress, signal }) {
      const storage = await connect();
      const folder = storage.root.children?.find((f) => f.directory && f.name === FOLDER) ?? (await storage.mkdir(FOLDER));
      const upload = folder.upload({ name, size });
      upload.on('progress', (p) => onProgress(p.bytesUploaded ?? p.bytesLoaded ?? 0));
      const complete = upload.complete;
      complete.catch(() => {});
      await pipeline(fs.createReadStream(filePath), upload, { signal });
      return (await complete).nodeId;
    },
    async open(remoteId, { start, end, signal }) {
      const file = await find(remoteId);
      // megajs ignores backpressure, so a slow viewer would pull the whole film into memory.
      // Fetching small windows on demand keeps memory flat.
      async function* windows() {
        for (let offset = start; offset <= end && !signal?.aborted; offset += WINDOW) {
          const last = Math.min(offset + WINDOW - 1, end);
          let remaining = last - offset + 1;
          // megajs treats end=0 as "to the end of the file"
          const part = file.download({ start: offset, end: Math.max(last, 1), maxConnections: 1, forceHttps: !process.env.MEGA_GATEWAY });
          for await (const chunk of part) {
            if (remaining <= 0) break;
            yield chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            remaining -= chunk.length;
          }
          if (remaining > 0) throw new Error('MEGA ended the download early.');
        }
      }
      // Wait for the first bytes, so a used-up transfer allowance shows up here and another copy can be tried.
      const source = windows();
      const first = await source.next();
      async function* all() {
        if (!first.done) yield first.value;
        yield* source;
      }
      return Readable.from(all(), { objectMode: false });
    },
    async remove(remoteId) {
      try {
        await (await find(remoteId)).delete(true);
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    },
    async close() {
      const storage = await session?.catch(() => null);
      storage?.api.close();
    },
  };
}

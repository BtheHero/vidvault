import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomId } from '../crypto.js';

/** Keeps files on the server's own disk. */
export function createLocal({ root }) {
  const resolve = (remoteId) => {
    const file = path.join(root, path.basename(remoteId));
    return file;
  };
  return {
    async check() {
      await fs.promises.mkdir(root, { recursive: true });
      await fs.promises.access(root, fs.constants.W_OK);
    },
    async quota() {
      const s = await fs.promises.statfs(root);
      return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
    },
    async put({ filePath, name, onProgress, signal }) {
      const remoteId = `${randomId(4)}-${name}`;
      let sent = 0;
      const source = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
      source.on('data', (chunk) => onProgress((sent += chunk.length)));
      try {
        await pipeline(source, fs.createWriteStream(resolve(remoteId)), { signal });
      } catch (err) {
        await fs.promises.rm(resolve(remoteId), { force: true });
        throw err;
      }
      return remoteId;
    },
    async open(remoteId, { start, end }) {
      const handle = await fs.promises.open(resolve(remoteId));
      return handle.createReadStream({ start, end });
    },
    async remove(remoteId) {
      await fs.promises.rm(resolve(remoteId), { force: true });
    },
  };
}

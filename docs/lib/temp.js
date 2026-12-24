import { randomId } from './util.js';

/*
 * Big files wait on disk, not in memory, between being downloaded and uploaded.
 * They live in the browser's private file system for this site or extension.
 */
const FOLDER = 'vidvault-temp';
const DAY = 24 * 3600 * 1000;

async function folder() {
  const root = await navigator.storage?.getDirectory?.();
  return root ? root.getDirectoryHandle(FOLDER, { create: true }) : null;
}

/** Returns { writable, file(), remove() }. Chunks are { type: 'write', data, position }. */
export async function createTemp() {
  const dir = await folder().catch(() => null); // unavailable in private windows
  const name = randomId();
  const handle = await dir?.getFileHandle(name, { create: true });
  if (handle?.createWritable) {
    return { writable: await handle.createWritable(), file: () => handle.getFile(), remove: () => dir.removeEntry(name).catch(() => {}) };
  }
  const chunks = [];
  return {
    writable: new WritableStream({ write({ data, position }) { chunks.push({ data: data.slice(), position }); } }),
    async file() {
      const inOrder = chunks.every((c, i) => c.position === (i ? chunks[i - 1].position + chunks[i - 1].data.length : 0));
      if (inOrder) return new Blob(chunks.map((c) => c.data));
      const all = new Uint8Array(chunks.reduce((max, c) => Math.max(max, c.position + c.data.length), 0));
      for (const c of chunks) all.set(c.data, c.position);
      return new Blob([all]);
    },
    async remove() { chunks.length = 0; },
  };
}

/** Clears what a crash or a closed tab left behind. */
export async function sweepTemp(maxAge = DAY) {
  const dir = await folder().catch(() => null);
  if (!dir) return;
  for await (const [name, handle] of dir.entries()) {
    const file = await handle.getFile?.().catch(() => null);
    if (!file || Date.now() - file.lastModified > maxAge) await dir.removeEntry(name).catch(() => {});
  }
}

const PIECE = 4 * 1024 * 1024;
/** Copies a stored video to a temporary file. */
export async function fetchToTemp(driver, id, size, { signal, onProgress = () => {} } = {}) {
  const temp = await createTemp();
  try {
    const writer = temp.writable.getWriter();
    for (let position = 0; position < size;) {
      signal?.throwIfAborted();
      const data = await driver.read(id, { start: position, end: Math.min(position + PIECE, size) - 1, signal });
      await writer.write({ type: 'write', data, position });
      onProgress((position += data.length) / size);
    }
    await writer.close();
    return temp;
  } catch (err) {
    await temp.writable.abort?.().catch(() => {});
    await temp.remove();
    throw err;
  }
}

import { driverFor } from './storage/index.js';
import { randomId } from './util.js';

const WINDOW = 2 * 1024 * 1024;
const KEEP = 6; // pieces kept in memory per video
const open = new Map(); // token -> reader

/** Reads a remote file in fixed pieces, keeping a few and fetching the next one early. */
export function pieceReader(driver, id, size) {
  const pieces = new Map();
  const load = (index) => {
    if (pieces.has(index)) {
      const hit = pieces.get(index);
      pieces.delete(index); // move to the back of the queue
      pieces.set(index, hit);
      return hit;
    }
    const start = index * WINDOW;
    const piece = driver.read(id, { start, end: Math.min(start + WINDOW, size) - 1 });
    piece.catch(() => pieces.delete(index));
    pieces.set(index, piece);
    while (pieces.size > KEEP) pieces.delete(pieces.keys().next().value);
    return piece;
  };
  return async (start, end) => {
    const index = Math.floor(start / WINDOW);
    const wanted = load(index);
    if ((index + 1) * WINDOW < size) load(index + 1).catch(() => {});
    const from = start - index * WINDOW;
    const data = (await wanted).subarray(from, end === null ? undefined : end - index * WINDOW + 1);
    return data.slice();
  };
}

export async function ready() {
  if (!navigator.serviceWorker) return false;
  await navigator.serviceWorker.register('sw.js');
  const { active } = await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return true;
  // A forced reload leaves the page without its worker until it is claimed.
  return new Promise((resolve) => {
    navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true), { once: true });
    setTimeout(() => resolve(Boolean(navigator.serviceWorker.controller)), 5000);
    active.postMessage('claim');
  });
}

navigator.serviceWorker?.addEventListener('message', async ({ data, ports: [port] }) => {
  if (data.type !== 'read') return;
  const file = open.get(data.token);
  if (!file) { port.postMessage({ error: 'closed' }); return; }
  if (data.start >= file.size) { port.postMessage({ outside: true, size: file.size }); return; }
  try {
    const bytes = await file.read(data.start, data.end);
    port.postMessage({ data: bytes.buffer, start: data.start, size: file.size, mime: file.mime }, [bytes.buffer]);
  } catch (err) {
    file.onError?.(err);
    port.postMessage({ error: err.message });
  }
});

/** Returns an address a <video> can play, and a function that releases it. */
export async function playable(account, copy, video, { onError } = {}) {
  const driver = driverFor(account);
  if (driver.url) return { src: await driver.url(copy.file), close() {} };
  if (!(await ready())) return null;
  const token = randomId(20);
  open.set(token, { read: pieceReader(driver, copy.file, video.size), size: video.size, mime: video.mime, onError });
  return { src: `play/${token}`, close: () => open.delete(token) };
}

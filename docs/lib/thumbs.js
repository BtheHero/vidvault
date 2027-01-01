import { frameReader } from './frames.js';
import { imageType, readImage } from './image.js';
import { addPicture } from './library.js';
import { driverFor } from './storage/index.js';

const memory = new Map(); // key -> promise of an object URL
let waiting = [];
let active = 0;

async function load(account, file, key) {
  const cache = await globalThis.caches?.open('vidvault-thumbs').catch(() => null);
  let res = await cache?.match(key);
  if (!res) {
    await new Promise((resolve) => { if (active < 5) resolve(); else waiting.push(resolve); });
    active++;
    try {
      res = new Response(await driverFor(account).read(file), { headers: { 'Content-Type': 'image/jpeg' } });
      await cache?.put(key, res.clone()).catch(() => {});
    } finally {
      active--;
      waiting.shift()?.();
    }
  }
  return URL.createObjectURL(await res.blob());
}

async function urlOf(kind, accounts, video) {
  for (const copy of video.copies) {
    const account = accounts.find((a) => a.id === copy.accountId);
    if (!account || !copy[kind]) continue;
    const key = `${kind}/${account.id}/${encodeURIComponent(copy[kind])}`;
    if (!memory.has(key)) memory.set(key, load(account, copy[kind], key));
    try { return await memory.get(key); } catch { memory.delete(key); }
  }
  return null;
}
/** Address of a video's thumbnail, or null when it has none. */
export const thumbUrl = (accounts, video) => urlOf('thumb', accounts, video);
/** The same for its sheet of pictures. */
export const boardUrl = (accounts, video) => urlOf('board', accounts, video);

/*
 * Files that VidVault did not store have no thumbnail. It is made when it is about to be seen, and kept for next time.
 */
const making = new Map(); // video id -> promise of an address or null
let line = Promise.resolve();
async function make(accounts, video) {
  const copy = video.copies.find((c) => c.found && accounts.some((a) => a.id === c.accountId));
  if (!copy || (video.kind === 'image' && video.size > 25e6)) return null;
  const account = accounts.find((a) => a.id === copy.accountId);
  const driver = driverFor(account);
  let picture = null;
  if (video.kind === 'image') {
    const blob = new Blob([await driver.read(copy.file)]);
    const type = await imageType(blob);
    if (type) picture = (await readImage(blob, type)).thumbnail;
  } else {
    const frames = frameReader({ size: video.size, read: (start, end) => driver.read(copy.file, { start, end: end - 1 }) }, { width: 480, height: 480 });
    try {
      const canvas = await frames.at(5, 10, video.duration ?? 60);
      if (canvas) picture = await (canvas.convertToBlob?.({ type: 'image/jpeg', quality: 0.8 }) ?? new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.8); }));
    } finally { frames.close(); }
  }
  if (!picture) return null;
  addPicture(account, video, picture, 'thumb').catch(() => {}); // only saves making it again
  return URL.createObjectURL(picture);
}
function makeThumb(accounts, video) {
  if (!making.has(video.id)) {
    const result = line.then(() => make(accounts, video)).catch(() => null); // one at a time
    making.set(video.id, result);
    line = result;
  }
  return making.get(video.id);
}

let watcher;
/** Loads an image's thumbnail once it is about to be seen. */
export function lazyThumb(img, accounts, video) {
  watcher ??= new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) if (isIntersecting) { watcher.unobserve(target); target.show(); }
  }, { rootMargin: '400px' });
  img.show = async () => { const src = await thumbUrl(accounts, video) ?? await makeThumb(accounts, video); if (src) img.src = src; else img.remove(); };
  watcher.observe(img);
}

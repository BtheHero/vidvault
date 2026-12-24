import { driverFor } from './storage/index.js';

const memory = new Map(); // key -> promise of an object URL
let waiting = [];
let active = 0;

async function load(account, copy, key) {
  const cache = await globalThis.caches?.open('vidvault-thumbs').catch(() => null);
  let res = await cache?.match(key);
  if (!res) {
    await new Promise((resolve) => { if (active < 5) resolve(); else waiting.push(resolve); });
    active++;
    try {
      res = new Response(await driverFor(account).read(copy.thumb), { headers: { 'Content-Type': 'image/jpeg' } });
      await cache?.put(key, res.clone()).catch(() => {});
    } finally {
      active--;
      waiting.shift()?.();
    }
  }
  return URL.createObjectURL(await res.blob());
}

/** Address of a video's thumbnail, or null when it has none. */
export async function thumbUrl(accounts, video) {
  for (const copy of video.copies) {
    const account = accounts.find((a) => a.id === copy.accountId);
    if (!account || !copy.thumb) continue;
    const key = `thumb/${account.id}/${encodeURIComponent(copy.thumb)}`;
    if (!memory.has(key)) memory.set(key, load(account, copy, key));
    try { return await memory.get(key); } catch { memory.delete(key); }
  }
  return null;
}

let watcher;
/** Loads an image's thumbnail once it is about to be seen. */
export function lazyThumb(img, accounts, video) {
  watcher ??= new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) if (isIntersecting) { watcher.unobserve(target); target.show(); }
  }, { rootMargin: '400px' });
  img.show = async () => { const src = await thumbUrl(accounts, video); if (src) img.src = src; else img.remove(); };
  watcher.observe(img);
}

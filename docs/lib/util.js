export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function randomId(length = 10) {
  let id = '';
  while (id.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte < 248 && id.length < length) id += ALPHABET[byte % 62]; // 248 = 4 * 62, keeps every letter equally likely
    }
  }
  return id;
}

export const base64url = (bytes) => btoa(Array.from(new Uint8Array(bytes), (b) => String.fromCharCode(b)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** Fetch that retries dropped connections, rate limits and server errors. */
export async function robustFetch(url, options = {}, { tries = 4 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      if (options.signal?.aborted || attempt >= tries) throw err;
    }
    if (res && res.status !== 429 && res.status < 500) return res;
    if (res && attempt >= tries) return res;
    options.signal?.throwIfAborted();
    await sleep(400 * 2 ** attempt);
  }
}

/** Runs one task at a time per key, across every tab of the site. */
const chains = new Map();
export function exclusive(key, task) {
  if (globalThis.navigator?.locks) return navigator.locks.request(`vidvault:${key}`, task);
  const next = (chains.get(key) ?? Promise.resolve()).then(task, task);
  chains.set(key, next.catch(() => {}));
  return next;
}

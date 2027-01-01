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

/** An id of the same form that is always the same for the same text. */
export function steadyId(text) {
  let id = '';
  for (let round = 0; round < 2; round++) { // 53 bits each time, of which 5 letters use 30
    let [a, b] = [0xdeadbeef ^ round, 0x41c6ce57 ^ round];
    for (const char of text) { a = Math.imul(a ^ char.codePointAt(0), 2654435761); b = Math.imul(b ^ char.codePointAt(0), 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    for (let n = 2 ** 32 * (b & 0x1fffff) + (a >>> 0), i = 0; i < 5; i++, n = Math.floor(n / 62)) id += ALPHABET[n % 62];
  }
  return id;
}

export const base64url = (bytes) => btoa(Array.from(new Uint8Array(bytes), (b) => String.fromCharCode(b)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const fromBase64url = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** Like fetch, but reports how much of the body has been sent, which fetch cannot do. */
function send(url, { method, headers = {}, body, signal, onUpload }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const stop = () => xhr.abort();
    const end = (finish, value) => { signal?.removeEventListener('abort', stop); finish(value); };
    xhr.open(method, url);
    xhr.responseType = 'arraybuffer';
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = (e) => onUpload(e.loaded);
    xhr.onload = () => {
      const received = new Headers(xhr.getAllResponseHeaders().trim().split(/[\r\n]+/).filter(Boolean).map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
      end(resolve, new Response([204, 304].includes(xhr.status) ? null : xhr.response, { status: xhr.status, headers: received }));
    };
    xhr.onerror = () => end(reject, new TypeError('The connection was lost while uploading.'));
    xhr.onabort = () => end(reject, signal?.reason ?? new Error('Cancelled'));
    signal?.throwIfAborted();
    signal?.addEventListener('abort', stop, { once: true });
    xhr.send(body);
  });
}

/** Fetch that retries dropped connections, rate limits and server errors. Pass onUpload to follow a large body. */
export async function robustFetch(url, options = {}, { tries = 4 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await (options.onUpload && globalThis.XMLHttpRequest ? send : fetch)(url, options);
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

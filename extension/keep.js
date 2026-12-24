/*
 * What an unfinished save has downloaded so far, kept on disk so that it can continue later, also after Firefox was
 * closed. Every save has its own folder of small files, because a file only reaches the disk once it is complete.
 */
import { createTemp } from './shared/lib/temp.js';

const FOLDER = 'vidvault-unfinished';
const META = 'meta.json';

const root = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(FOLDER, { create: true });

/** Files in memory with the same methods as below. For when there is no disk to use, such as in private windows. */
export function memoryStore() {
  const files = new Map();
  return withMeta({
    names: async () => [...files.keys()],
    get: async (name) => files.get(name) ?? null,
    put: async (name, blob) => { files.set(name, blob); },
    remove: async (name) => { files.delete(name); },
    clear: async () => files.clear(),
    async temp(name) {
      const temp = await createTemp();
      return { writable: temp.writable, file: async () => { const file = await temp.file(); files.set(name, file); return file; }, remove: () => temp.remove() };
    },
  });
}

export async function openStore(id) {
  let dir;
  try { dir = await (await root()).getDirectoryHandle(id, { create: true }); } catch { return memoryStore(); }
  const remove = (name) => dir.removeEntry(name).catch(() => {});
  const names = async () => { const all = []; for await (const name of dir.keys()) all.push(name); return all; };
  const get = async (name) => { try { return await (await dir.getFileHandle(name)).getFile(); } catch { return null; } };
  return withMeta({
    names, get, remove,
    async put(name, blob) {
      const out = await (await dir.getFileHandle(name, { create: true })).createWritable();
      try { await out.write(blob); await out.close(); } catch (err) { await out.abort().catch(() => {}); throw err; }
    },
    async clear() { for (const name of await names()) await remove(name); },
    async temp(name) {
      const handle = await dir.getFileHandle(name, { create: true });
      return { writable: await handle.createWritable(), file: () => handle.getFile(), remove: () => remove(name) };
    },
  });
}

function withMeta(store) {
  return {
    ...store,
    /** { from, total, type, name, done } about the download, or {} */
    async meta() { try { return JSON.parse(await (await store.get(META)).text()); } catch { return {}; } },
    setMeta: (meta) => store.put(META, new Blob([JSON.stringify(meta)])),
    /** How much there is to continue with: { bytes, total, done } */
    async kept() {
      const { total = null, done = null } = await this.meta();
      let bytes = 0;
      for (const name of await store.names()) if (done === 'stream' ? name === 'joined' : /^[fp]\./.test(name)) bytes += (await store.get(name))?.size ?? 0;
      return { bytes, total, done: Boolean(done) };
    },
  };
}

export const removeStore = async (id) => { try { await (await root()).removeEntry(id, { recursive: true }); } catch { /* already gone */ } };

/** Deletes the folders of saves that are no longer listed. */
export async function sweepStores(ids) {
  try { for await (const name of (await root()).keys()) if (!ids.includes(name)) await removeStore(name); } catch { /* nothing kept */ }
}

/* ---------- pieces of a stream ---------- */

const TEMPORARY = /^(token|tok|sig|sign|signature|hash|hmac|hdnts|hdnea|key|key-pair-id|policy|auth|expires?|expiry|exp|e|st|t|ts|time|timestamp|session|sid|nonce|rand|r|_)$/i;
/** An address without the parts that change each time a page is loaded, so that a new link to the same file is recognised. */
export function stableUrl(url) {
  const { pathname, searchParams } = new URL(url);
  const rest = [...searchParams].filter(([name, value]) => !TEMPORARY.test(name) && value.length <= 16 && !/^\d{9,}$/.test(value)).map((p) => p.join('=')).sort();
  return `${pathname}?${rest.join('&')}`;
}
const hashOf = async (text) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');

const CHUNK = 4 * 1024 * 1024;
const SAMPLE = 64 * 1024;
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Reads the first bytes of an answer and drops the rest. */
async function readStart(res, size) {
  const reader = res.body.getReader();
  const out = new Uint8Array(size);
  let at = 0;
  while (at < size) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value.subarray(0, size - at);
    out.set(part, at);
    at += part.length;
  }
  reader.cancel().catch(() => {});
  return out.subarray(0, at);
}
const rangeOf = (res) => { const m = /^bytes (\d+)-\d+\/(\d+)/.exec(res.headers.get('content-range') ?? ''); return m && { start: Number(m[1]), total: Number(m[2]) }; };

/**
 * Wraps a fetch so that whatever it brings in is kept, and is not downloaded again next time.
 * A kept piece is a file called p.<address hash>.<size of the whole>.<r if the server allows ranges>.<start>.<length>.
 */
export async function keepPieces(get, store) {
  const known = new Map(); // address hash -> { total, ranges, parts: [{ name, start, end, old }] }
  const add = (name, old = false) => {
    const [, key, total, ranges, start, length] = name.split('.');
    if (!known.has(key)) known.set(key, { total: Number(total), ranges: ranges === 'r', parts: [] });
    known.get(key).parts.push({ name, start: Number(start), end: Number(start) + Number(length), old });
  };
  const unclear = new Set(); // hashes that more than one address had: these are not kept
  for (const name of await store.names()) if (name.startsWith('p.')) add(name, true); else if (name.startsWith('x.')) unclear.add(name.slice(2));

  const forget = async (keys) => { for (const key of keys) { const { parts = [] } = known.get(key) ?? {}; known.delete(key); for (const p of parts) await store.remove(p.name); } };
  const users = new Map(); // hash -> address, in this run
  let moved = 0;

  /** The kept parts that follow each other from a position on. */
  function follow({ parts }, from, most) {
    const list = [];
    for (let at = from; list.length < most;) {
      const next = parts.filter((p) => p.start <= at && p.end > at).sort((a, b) => b.end - a.end)[0];
      if (!next) break;
      list.push({ ...next, skip: at - next.start });
      at = next.end;
    }
    return list;
  }

  // Before using what an earlier run left, compare a little of it with what the site sends now, once per folder.
  const checks = new Map();
  async function check(url, init, entry, part) {
    const res = await get(url, { ...init, headers: { Range: `bytes=${part.start}-${Math.min(part.end, part.start + SAMPLE) - 1}` } });
    if (!res.ok) return res;
    const range = rangeOf(res);
    if (!range && part.start) { res.body?.cancel().catch(() => {}); return false; }
    const size = Math.min(SAMPLE, part.end - part.start);
    const ours = new Uint8Array(await (await store.get(part.name)).slice(0, size).arrayBuffer());
    return (!range || (range.total === entry.total && range.start === part.start)) && same(ours, await readStart(res, size));
  }

  async function fromStore(url, init, key, start, end) {
    const entry = known.get(key);
    if (!entry || start >= entry.total) return null;
    // A server without ranges sends whole files only, so a part of one is no use.
    if (!entry.ranges && follow(entry, 0, Infinity).at(-1)?.end !== entry.total) return null;
    const parts = follow(entry, start, 8);
    if (!parts.length) return null;
    const old = parts.find((p) => p.old);
    if (old) {
      const folder = new URL(url).pathname.replace(/[^/]*$/, '');
      if (!checks.has(folder) && checks.size < 4) checks.set(folder, check(url, init, entry, old));
      let verdict;
      try { verdict = await checks.get(folder); } catch (err) { checks.delete(folder); throw err; }
      if (verdict instanceof Response) { checks.delete(folder); return verdict; }
      if (verdict === false) { await forget([...known.keys()].filter((k) => known.get(k).parts.some((p) => p.old))); return null; }
    }
    const files = await Promise.all(parts.map((p) => store.get(p.name)));
    if (files.some((f) => !f)) { await forget([key]); return null; }
    const last = Math.min(parts.at(-1).end, end ?? Infinity);
    const body = new Blob(files.map((f, i) => f.slice(parts[i].skip))).slice(0, last - start);
    return new Response(body.stream(), { status: 206, headers: { 'Content-Range': `bytes ${start}-${last - 1}/${entry.total}`, 'Content-Length': String(last - start) } });
  }

  function keepWhilePassing(res, key, start, total, signal) {
    const reader = res.body.getReader();
    const flag = res.status === 206 ? 'r' : 'w';
    let at = start;
    let held = [];
    let size = 0;
    let keep = true;
    const flush = async (whole) => {
      if (!keep || !size || unclear.has(key)) return;
      const blob = new Blob(held);
      const name = `p.${key}.${whole}.${flag}.${at - size}.${size}`;
      held = [];
      size = 0;
      try { await store.put(name, blob); add(name); } catch { keep = false; } // a full disk: go on without keeping
    };
    // The reader often stops a request halfway. Nobody asks for the rest then, so this is the moment to keep what came.
    signal?.addEventListener('abort', () => { if (total && size >= SAMPLE) flush(total); }, { once: true });
    const body = new ReadableStream({
      async pull(controller) {
        let step;
        try { step = await reader.read(); } catch (err) { if (total) await flush(total); throw err; }
        const { done, value } = step;
        if (done) {
          await flush(total ?? at);
          return controller.close();
        }
        if (at === 0 && /^\ufeff?#EXTM3U/.test(new TextDecoder().decode(value.subarray(0, 12)))) keep = false; // playlists change
        moved += value.length;
        at += value.length;
        if (keep) { held.push(value.slice()); size += value.length; }
        if (total && (size >= CHUNK || at >= total)) await flush(total);
        else if (size > 32 * 1024 * 1024) { keep = false; held = []; } // no idea where this ends
        controller.enqueue(value);
      },
      async cancel(reason) { reader.cancel(reason).catch(() => {}); if (total && size >= SAMPLE) await flush(total); },
    }, { highWaterMark: 0 });
    return Object.defineProperties(new Response(body, { status: res.status, headers: res.headers }), { url: { value: res.url }, redirected: { value: res.redirected } });
  }

  return {
    /** Bytes that really came from the network. */
    moved: () => moved,
    async fetch(url, init = {}) {
      const headers = new Headers(init.headers);
      const wanted = /^bytes=(\d+)-(\d*)$/.exec(headers.get('range') ?? 'bytes=0-');
      const key = await hashOf(stableUrl(url));
      if (users.has(key) && users.get(key) !== url && !unclear.has(key)) {
        unclear.add(key);
        await forget([key]);
        await store.put(`x.${key}`, new Blob(['-'])).catch(() => {});
      }
      users.set(key, url);
      if (wanted && !unclear.has(key)) {
        const kept = await fromStore(url, init, key, Number(wanted[1]), wanted[2] ? Number(wanted[2]) + 1 : null);
        if (kept) return kept;
      }
      const res = await get(url, init);
      if (!res.ok || !res.body || unclear.has(key) || /mpegurl|html|dash\+xml/i.test(res.headers.get('content-type') ?? '') || /\.(m3u8?|mpd)$/i.test(new URL(url).pathname)) return res;
      const range = rangeOf(res);
      if (res.status === 206 ? !range : res.status !== 200) return res;
      const total = range?.total ?? (res.headers.get('content-encoding') ? null : Number(res.headers.get('content-length')) || null);
      if (total && total < 2048) return res; // keys and other small things
      const entry = known.get(key);
      if (entry && total && entry.total !== total) await forget([key]);
      return keepWhilePassing(res, key, range?.start ?? 0, total, init.signal);
    },
  };
}

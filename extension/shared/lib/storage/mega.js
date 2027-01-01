import { Storage } from '../../vendor/megajs.js';
import endpoints from '../endpoints.js';
import { exclusive, sleep } from '../util.js';

const FOLDER = 'VidVault';
const OURS = /\[[A-Za-z0-9]{10}\]\.|^vidvault-index\.json$/; // names of files that VidVault stored
const options = () => ({ keepalive: false, gateway: endpoints.mega });

/** Signs in once and returns a reusable session, so neither password nor 2FA code is stored. */
export async function megaLogin({ email, password, code }) {
  const storage = new Storage({ ...options(), email, password, autoload: false, ...(code ? { secondFactorCode: code } : {}) });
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

/**
 * To browsers, MEGA sends an old copy of the file list, with a bookmark (sn) from which to ask what changed since.
 * megajs only does that when it keeps a connection open all the time, so it is done here, once per look.
 */
async function catchUp(storage, sid, sn) {
  for (let failures = 0; sn;) {
    const res = await storage.api.fetch(`${endpoints.mega}sc?${new URLSearchParams({ sn, sid })}`, { method: 'POST' }).catch(() => null);
    const answer = res?.ok ? await res.json() : -3; // -3 means try again
    if (answer === -3 && ++failures < 6) { await sleep(250 * 2 ** failures); continue; }
    if (typeof answer === 'number') throw new Error(`MEGA did not send the latest list of files (${answer}).`);
    for (const change of answer.a ?? []) {
      if (change.a === 't') {
        for (const node of change.t?.f ?? []) { storage.parents.set(node.h, node.p); storage._importFile(node); }
      } else if (change.a === 'd') { // also sent when something moves, followed by a "t" with its new place
        delete storage.files[change.n];
        storage.parents.delete(change.n);
      } else if (change.a === 'u' && change.at) storage.files[change.n]?.decryptAttributes(change.at);
    }
    sn = answer.w ? null : answer.sn; // w: nothing more for now
  }
}

const FRESH = 10 * 60_000; // how long a download address is reused; MEGA keeps them working for longer

export function createMega(config) {
  let session = null;
  const addresses = new Map(); // file id -> { until, answer }

  /** The same file, but it asks MEGA only once where its data is. Reading a video takes many small reads. */
  const quick = (file) => Object.create(file, { api: { value: {
    fetch: (...args) => file.api.fetch(...args),
    request(query, done) {
      let known = addresses.get(file.nodeId);
      if (!known || known.until < Date.now()) {
        known = { until: Date.now() + FRESH, answer: new Promise((resolve, reject) => { file.api.request(query, (err, answer) => (err ? reject(err) : resolve(answer))); }) };
        addresses.set(file.nodeId, known);
      }
      known.answer.then((answer) => done(null, answer), done);
    },
  } } });

  function connect(fresh = false) {
    if (fresh) session = null;
    session ??= (async () => {
      const storage = Storage.fromJSON({ ...config, options: { ...options(), email: config.email } });
      await storage.ready;
      // megajs loses files that MEGA lists before their folder, so remember where each one belongs.
      storage.parents = new Map();
      const add = storage._importFile;
      storage._importFile = function remember(node) { this.parents.set(node.h, node.p); return add.call(this, node); };
      let sn;
      const request = storage.api.request.bind(storage.api);
      storage.api.request = (json, done, ...rest) => request(json, json.a === 'f' ? (err, answer) => { sn = answer?.sn; done(err, answer); } : done, ...rest);
      await storage.reload(true);
      await catchUp(storage, config.sid, sn);
      storage.status = 'ready'; // megajs leaves restored sessions marked as closed
      return storage;
    })().catch((err) => {
      session = null;
      throw /ESID|\(-15\)/.test(err.message) ? new Error('The MEGA session has ended. Reconnect this account.') : err;
    });
    return session;
  }
  const inside = (storage, ids) => Object.values(storage.files).filter((f) => ids.includes(storage.parents.get(f.nodeId)));
  /** Usually one. MEGA allows several folders with the same name, and two saves at once used to make two. */
  const foldersOf = (storage) => inside(storage, [storage.root.nodeId]).filter((f) => f.directory && f.name === FOLDER)
    .sort((a, b) => a.timestamp - b.timestamp || (a.nodeId < b.nodeId ? -1 : 1));
  async function folder() {
    const [known] = foldersOf(await connect());
    return known ?? exclusive(`mega-folder:${config.user}`, async () => {
      const storage = await connect(true); // someone else may have made it by now
      return foldersOf(storage)[0] ?? storage.mkdir(FOLDER);
    });
  }
  async function find(id) {
    const file = (await connect()).files[id] ?? (await connect(true)).files[id];
    if (!file) throw Object.assign(new Error('The file is no longer in this MEGA account.'), { status: 404 });
    return file;
  }

  return {
    async quota() {
      const info = await (await connect()).getAccountInfo();
      return { total: info.spaceTotal, free: Math.max(0, info.spaceTotal - info.spaceUsed) };
    },
    async list() {
      const storage = await connect(true);
      const ours = foldersOf(storage).map((f) => f.nodeId);
      // 'in' the VidVault folder, 'out' for elsewhere in the cloud drive, null for the bin, and for old versions of a file.
      const places = new Map([[storage.root.nodeId, 'out'], ...ours.map((id) => [id, 'in'])]);
      const placeOf = (id) => {
        if (!places.has(id)) {
          places.set(id, null); // until it is known, so that a circle ends
          places.set(id, storage.files[id]?.directory ? placeOf(storage.parents.get(id)) : null);
        }
        return places.get(id);
      };
      return Object.values(storage.files).filter((f) => !f.directory).map((f) => ({ f, place: placeOf(storage.parents.get(f.nodeId)) })).filter(({ place }) => place)
        .map(({ f, place }) => ({ id: f.nodeId, name: f.name ?? '', size: f.size, at: f.timestamp * 1000, outside: place === 'out' }));
    },
    async put(name, blob, { onProgress = () => {}, signal, replace } = {}) {
      const target = await folder();
      // megajs breaks, and never finishes, if MEGA confirms the last piece before it has worked out the file's key.
      // So that confirmation is held back until the key is there.
      const api = {
        request: (...args) => target.api.request(...args),
        async fetch(url, init) {
          const res = await target.api.fetch(url, init);
          const answer = await res.arrayBuffer();
          while (answer.byteLength && res.ok && !upload.key && !upload.destroyed) await sleep(5);
          return { status: res.status, arrayBuffer: async () => answer };
        },
      };
      const upload = Object.create(target, { api: { value: api } }).upload({ name, size: blob.size, target });
      upload.complete.catch(() => {}); // reported through the race below
      upload.on('progress', (p) => onProgress(p.bytesUploaded / blob.size));
      const failed = new Promise((_, reject) => {
        upload.on('error', reject);
        upload.complete.catch(reject);
        signal?.addEventListener('abort', () => { reject(signal.reason); upload.destroy(); }, { once: true });
      });
      failed.catch(() => {});
      const send = async () => {
        const reader = blob.stream().getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await new Promise((resolve) => { upload.write(value, resolve); });
        }
        upload.end();
        return (await upload.complete).nodeId;
      };
      const id = await Promise.race([send(), failed]);
      onProgress(1);
      // MEGA cannot overwrite, so the old version goes once the new one is safe.
      if (replace) await (await find(replace)).delete(true).catch(() => {});
      return id;
    },
    async read(id, { start = 0, end, signal, again = true } = {}) {
      const file = await find(id);
      const last = end ?? file.size - 1;
      const wanted = last - start + 1;
      if (wanted <= 0) return new Uint8Array();
      const out = new Uint8Array(wanted);
      let at = 0;
      // megajs treats end=0 as "to the end of the file", so ask for a little more and trim.
      const stream = quick(file).download({ start, end: Math.max(last, 1), maxConnections: 1 });
      const done = new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => { stream.destroy(); reject(signal.reason); }, { once: true });
        stream.on('data', (chunk) => {
          const part = chunk.subarray(0, wanted - at);
          out.set(part, at);
          at += part.length;
        });
        stream.on('error', reject);
        stream.on('end', () => (at === wanted ? resolve() : reject(new Error('MEGA ended the download early.'))));
      });
      try { await done; } catch (err) {
        addresses.delete(id);
        if (!again || signal?.aborted || err.timeLimit) throw err; // timeLimit: MEGA's traffic limit is reached
        return this.read(id, { start, end, signal, again: false });
      }
      return out;
    },
    async remove(id) {
      try { const file = await find(id); await file.delete(OURS.test(file.name)); } catch (err) { if (err.status !== 404) throw err; }
    },
  };
}

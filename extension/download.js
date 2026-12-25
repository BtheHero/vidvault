import { dashToHls } from './dash.js';
import { readManifest } from './detect.js';
import { keepPieces, memoryStore, stableUrl } from './keep.js';
import { cuttable, openForCutting, stamp, writeParts } from './shared/lib/cut.js';
import { inspect, mediabunny, repackage } from './shared/lib/media.js';
import { sleep } from './shared/lib/util.js';

/*
 * Each download gets a function `get(url, options)` that fetches the way the page did.
 * and a store (see keep.js) that holds what it has so far. All ways below return { blob, type, name, cut }.
 * section: { start, end } in seconds, to save only that part. cut says that this was done already.
 */

const refused = (what, status) => new Error(`The site refused the ${what} (HTTP ${status}).${[401, 403, 410].includes(status) ? ' Its link has probably expired. Reload the page, press play and save again.' : ''}`);
const final = (message) => Object.assign(new Error(message), { final: true });
/** A player's length tells its own file apart from adverts and other videos on the page. */
const sameLength = (a, b) => !a || !b || Math.abs(a - b) <= 2 + b * 0.03;
const WRONG = 'Could not tell which file belongs to this player. Open the extension’s window and pick one.';

const PART = 8 * 1024 * 1024;
const OVERLAP = 64 * 1024;
const partName = (n) => `f.${String(n).padStart(6, '0')}`;

/** What a store holds if everything was downloaded already, for example when only the upload failed. */
export async function finished(store) {
  const { done, type, name, cut = false } = await store.meta();
  if (done === 'stream') { const blob = await store.get('joined'); return blob && { blob, type, name, cut }; }
  return done ? { blob: new Blob(await fileParts(store), { type }), type, name } : null;
}
const fileParts = async (store) => Promise.all((await store.names()).filter((n) => n.startsWith('f.')).sort().map((n) => store.get(n)));

/** A plain file. Picks up where it stopped, whether the connection dropped just now or the store is from an earlier day. */
export async function downloadFile(get, url, { signal, onStage, length, section, store = memoryStore() }) {
  if (section) { const part = await downloadPart(get, url, { signal, onStage, length, store, section }); if (part) return part; }
  const name = new URL(url).pathname;
  const from = stableUrl(url);
  let meta = await store.meta();
  let parts = await fileParts(store); // what is on disk
  let held = []; // what is not yet
  let heldSize = 0;
  let position = parts.reduce((sum, p) => sum + p.size, 0);
  const flush = async () => {
    if (!heldSize) return;
    const file = partName(parts.length);
    await store.put(file, new Blob(held));
    parts.push(await store.get(file));
    held = [];
    heldSize = 0;
  };
  let restarts = 0;
  const startOver = async () => {
    if (++restarts > 3) throw final('The connection keeps dropping, and the site does not allow continuing.');
    await store.clear();
    [meta, parts, held, heldSize, position] = [{}, [], [], 0, 0];
  };

  async function attempt() {
    // Asks for a little that is already here too, to be sure that it is still the same file.
    const start = Math.max(0, position - OVERLAP);
    const res = await get(url, { signal, headers: position ? { Range: `bytes=${start}-` } : {} });
    if (position && res.status === 416) { await startOver(); return false; }
    if (!res.ok) throw final(refused('download', res.status).message);
    let expected = null;
    if (position && res.status === 206) {
      const [, at, total] = /^bytes (\d+)-\d+\/(\d+|\*)/.exec(res.headers.get('content-range') ?? '') ?? [];
      if (Number(at) !== start || (meta.total && total !== '*' && Number(total) !== meta.total)) { res.body.cancel().catch(() => {}); await startOver(); return false; }
      meta = { ...meta, from };
      expected = new Uint8Array(await new Blob([...parts, ...held]).slice(start, position).arrayBuffer());
    } else {
      if (position) await startOver(); // the site sends the whole file again
      const type = res.headers.get('content-type') ?? '';
      if (/^text\/html/i.test(type)) throw final('The site sent a web page instead of the video.');
      meta = { from, name, type, total: res.headers.get('content-encoding') ? null : Number(res.headers.get('content-length')) || null };
      await store.setMeta(meta);
    }
    const reader = res.body.getReader();
    for (let checked = 0; ;) {
      let { done, value } = await reader.read();
      if (done) break;
      if (expected && checked < expected.length) {
        const overlap = value.subarray(0, expected.length - checked);
        if (overlap.some((x, i) => x !== expected[checked + i])) { reader.cancel().catch(() => {}); await startOver(); return false; }
        checked += overlap.length;
        value = value.subarray(overlap.length);
        if (!value.length) continue;
      }
      held.push(value.slice());
      heldSize += value.length;
      position += value.length;
      failures = 0;
      if (heldSize >= PART) await flush();
      onStage('Downloading', meta.total ? Math.min(1, position / meta.total) : null, { loaded: position, total: meta.total });
    }
    if (meta.total && position < meta.total) throw new Error('The download ended early.');
    return true;
  }

  let failures = 0;
  try {
    while (!meta.done) {
      try { if (await attempt()) break; } catch (err) {
        if (signal.aborted || err.final || ++failures > 4) throw err;
        await sleep(500 * 2 ** failures);
      }
    }
  } catch (err) {
    await flush().catch(() => {});
    throw signal.aborted ? signal.reason : err;
  }
  await flush();
  const blob = new Blob(parts, { type: meta.type });
  if (length && !sameLength((await inspect(blob))?.duration, length)) { await store.clear(); throw new Error(WRONG); }
  await store.setMeta({ ...meta, done: 'file' });
  return { blob, type: meta.type, name };
}

/** Fetches pieces of a file or stream for Mediabunny, keeping each in the store. */
async function pieceSource(get, store, signal) {
  const { UrlSource } = await mediabunny();
  const pieces = await keepPieces(get, store);
  let refusedPiece = null;
  const fetchFn = async (input, init = {}) => {
    const answer = await pieces.fetch(typeof input === 'string' || input instanceof URL ? String(input) : input.url, { ...init, headers: new Headers(init.headers ?? input.headers), signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
    refusedPiece = answer.status >= 400 ? answer.status : null;
    return answer;
  };
  return {
    moved: () => pieces.moved(),
    refused: () => refusedPiece,
    // Gives up on a piece after a few tries, so a dead stream fails with a message.
    remote: (path) => new UrlSource(path, { fetchFn, handleUnhandledError: (err) => { if (!signal.aborted) console.warn(err); }, getRetryDelay: (attempts) => (signal.aborted || attempts >= 4 ? null : 2 ** attempts) }),
  };
}

/** Writes one section of an opened video to the store. zero: the time in the file at which players start counting. */
async function writeSection(file, section, zero, { signal, onProgress, store }) {
  const duration = (await file.input.getDurationFromMetadata().catch(() => null) ?? await file.input.computeDuration()) - zero;
  if (section.start >= duration - 0.1) throw final(`The section starts after the end. This video is ${stamp(duration)} long.`);
  const part = { start: section.start + zero, end: Math.min(section.end ?? Infinity, duration) + zero };
  // It begins at the complete frame before the start, or at one so close after it that nobody would notice.
  const { after } = await file.keys(part.start);
  if (after !== null && after - part.start < 0.1 && after < part.end) part.start = after;
  const made = await writeParts(file, [part], { signal, onProgress, temp: () => store.temp('joined') });
  const blob = await made.temp.file();
  const meta = { ...(await store.meta()), type: `video/${made.ext}`, done: 'stream', cut: true };
  await store.setMeta(meta);
  for (const name of await store.names()) if (/^[fpx]\./.test(name)) await store.remove(name); // no longer needed
  return { blob, type: meta.type, name: meta.name, cut: true };
}

/** Cuts a section out of a file that is already here. */
export async function cutFile({ blob }, section, { signal, onStage, store }) {
  onStage('Cutting the section', 0);
  const file = await openForCutting({ size: blob.size, read: async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()) }, { signal, ahead: true });
  try { return await writeSection(file, section, 0, { signal, onProgress: (p) => onStage('Cutting the section', p), store }); } finally { file.close(); }
}

/** Downloads only what is needed for a section of a file. Returns null when the site only hands out whole files. */
async function downloadPart(get, url, { signal, onStage, length, store, section }) {
  const trial = await get(url, { signal, headers: { Range: 'bytes=0-1' } });
  trial.body?.cancel().catch(() => {});
  if (!trial.ok) throw refused('download', trial.status);
  if (trial.status !== 206 || (await store.meta()).total) return null; // total: the whole file is on its way already
  if (/^text\/html/i.test(trial.headers.get('content-type') ?? '')) throw new Error('The site sent a web page instead of the video.');
  const { ALL_FORMATS, Input } = await mediabunny();
  const source = await pieceSource(get, store, signal);
  onStage('Finding the section');
  let file;
  try {
    file = await cuttable(new Input({ formats: ALL_FORMATS, source: source.remote(url) }));
    if (length && !sameLength(await file.input.getDurationFromMetadata().catch(() => null), length)) throw new Error(WRONG);
    await store.setMeta({ from: stableUrl(url), name: new URL(url).pathname });
    return await writeSection(file, section, 0, { signal, store, onProgress: progressOf(source, onStage) });
  } catch (err) {
    throw signal.aborted ? signal.reason : source.refused() ? refused('download', source.refused()) : err;
  } finally { file?.close(); }
}
const progressOf = (source, onStage) => (p) => onStage('Downloading the section', p, { loaded: source.moved(), total: p > 0.03 ? source.moved() / p : null, estimated: true });

/** An HLS or DASH stream: fetches the pieces of the best quality and joins them into one file. */
export async function downloadStream(get, url, { signal, onStage, length, section, store = memoryStore() }) {
  onStage('Reading the stream');
  const res = await get(url, { signal });
  if (!res.ok) throw refused('stream', res.status);
  const text = await res.text();
  if (readManifest(text, url).drm) throw new Error('This video is protected with DRM.');
  const { CustomPathedSource, BufferSource, HLS_FORMATS, Input, MP4 } = await mediabunny();
  const formats = [...new Set([...HLS_FORMATS, MP4])];
  const base = res.url || url;
  const pieces = await pieceSource(get, store, signal);
  const { remote } = pieces;

  let makeInput;
  if (/<MPD[\s>]/.test(text)) {
    const { master, files } = dashToHls(text, base);
    const encoder = new TextEncoder();
    makeInput = () => new Input({
      formats, source: new CustomPathedSource('master.m3u8', ({ path, isRoot }) => (isRoot ? new BufferSource(encoder.encode(master)) : files.has(path) ? new BufferSource(encoder.encode(files.get(path))) : remote(path))),
    });
  } else {
    if (!/^\s*#EXTM3U/.test(text.replace(/^\ufeff/, ''))) throw new Error('The stream’s description could not be read.');
    makeInput = () => new Input({ formats, source: remote(base), formatOptions: { hls: { offsetTimestampsByDateTime: false } } });
  }

  let made;
  try {
    const probe = makeInput();
    try {
      const video = await probe.getPrimaryVideoTrack();
      if (!video) throw new Error('The stream has no picture.');
      if (await video.isLive()) throw new Error('This is a live stream. Save it once it has ended.');
      if (!sameLength(await video.getDurationFromMetadata(), length)) throw new Error(WRONG);
    } finally { probe.dispose(); }
    await store.setMeta({ from: stableUrl(url), name: new URL(url).pathname });
    if (section) {
      const file = await cuttable(makeInput());
      // Players count from the first picture, whatever time the stream itself gives it.
      try { return await writeSection(file, section, await file.video.getFirstTimestamp(), { signal, store, onProgress: progressOf(pieces, onStage) }); } finally { file.close(); }
    }
    made = await repackage(makeInput, { signal, temp: () => store.temp('joined'), onProgress: (p, written) => onStage('Downloading', p, { loaded: written, total: p > 0.03 ? Math.max(written, written / p) : null, estimated: true, moved: pieces.moved() || null }) });
    if (!made) await store.clear();
    if (!made) throw new Error('This stream uses a format that cannot be stored as one file.');
  } catch (err) { throw pieces.refused() && !signal.aborted ? refused('stream', pieces.refused()) : err; }
  const blob = await made.temp.file();
  const meta = { ...(await store.meta()), type: `video/${made.ext}`, done: 'stream' };
  await store.setMeta(meta);
  for (const file of await store.names()) if (/^[px]\./.test(file)) await store.remove(file); // joined, so no longer needed
  return { blob, type: meta.type, name: meta.name };
}

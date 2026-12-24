import { dashToHls } from './dash.js';
import { readManifest } from './detect.js';
import { inspect, mediabunny, repackage } from './shared/lib/media.js';
import { createTemp } from './shared/lib/temp.js';
import { sleep } from './shared/lib/util.js';

/*
 * Each download gets a function `get(url, options)` that fetches the way the page did.
 * Both ways below return { blob, type, cleanup }.
 */

const refused = (what, status) => new Error(`The site refused the ${what} (HTTP ${status}).${[401, 403, 410].includes(status) ? ' Its link has probably expired. Reload the page, press play and save again.' : ''}`);
const final = (message) => Object.assign(new Error(message), { final: true });
/** A player's length tells its own file apart from adverts and other videos on the page. */
const sameLength = (a, b) => !a || !b || Math.abs(a - b) <= 2 + b * 0.03;
const WRONG = 'Could not tell which file belongs to this player. Open the extension’s window and pick one.';

/** A plain file. Picks up where it stopped if the connection drops. */
export async function downloadFile(get, url, { signal, onStage, length }) {
  const temp = await createTemp();
  const writer = temp.writable.getWriter();
  let position = 0;
  let total = null;
  let type = '';
  try {
    for (let failures = 0; ;) {
      try {
        const res = await get(url, { signal, headers: position ? { Range: `bytes=${position}-` } : {} });
        if (!res.ok) throw final(refused('download', res.status).message);
        if (position && res.status !== 206) throw final('The connection dropped and the site does not allow continuing.');
        if (!position) {
          type = res.headers.get('content-type') ?? '';
          total = res.headers.get('content-encoding') ? null : Number(res.headers.get('content-length')) || null;
          if (/^text\/html/i.test(type)) throw final('The site sent a web page instead of the video.');
        }
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writer.write({ type: 'write', data: value, position });
          position += value.length;
          failures = 0;
          onStage('Downloading', total ? Math.min(1, position / total) : null, { loaded: position, total });
        }
        if (!total || position >= total) break;
        throw new Error('The download ended early.');
      } catch (err) {
        if (signal.aborted || err.final || ++failures > 4) throw err;
        await sleep(500 * 2 ** failures);
      }
    }
    await writer.close();
    const blob = await temp.file();
    if (length && !sameLength((await inspect(blob))?.duration, length)) throw new Error(WRONG);
    return { blob, type, cleanup: () => temp.remove() };
  } catch (err) {
    await writer.abort().catch(() => {});
    await temp.remove();
    throw signal.aborted ? signal.reason : err;
  }
}

/** An HLS or DASH stream: fetches the pieces of the best quality and joins them into one file. */
export async function downloadStream(get, url, { signal, onStage, length }) {
  onStage('Reading the stream');
  const res = await get(url, { signal });
  if (!res.ok) throw refused('stream', res.status);
  const text = await res.text();
  if (readManifest(text, url).drm) throw new Error('This video is protected with DRM.');
  const { CustomPathedSource, BufferSource, HLS_FORMATS, Input, MP4, UrlSource } = await mediabunny();
  const formats = [...new Set([...HLS_FORMATS, MP4])];
  const base = res.url || url;
  let refusedPiece = null;
  const fetchFn = async (input, init = {}) => {
    const answer = await get(typeof input === 'string' || input instanceof URL ? String(input) : input.url, { ...init, headers: new Headers(init.headers ?? input.headers) });
    refusedPiece = answer.status >= 400 ? answer.status : null;
    return answer;
  };
  // Gives up on a piece after a few tries, so a dead stream fails with a message.
  const remote = (path) => new UrlSource(path, { fetchFn, getRetryDelay: (attempts) => (signal.aborted || attempts >= 4 ? null : 2 ** attempts) });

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
    made = await repackage(makeInput, { signal, onProgress: (p, written) => onStage('Downloading', p, { loaded: written, total: p > 0.03 ? Math.max(written, written / p) : null, estimated: true }) });
    if (!made) throw new Error('This stream uses a format that cannot be stored as one file.');
  } catch (err) { throw refusedPiece && !signal.aborted ? refused('stream', refusedPiece) : err; }
  return { blob: await made.temp.file(), type: `video/${made.ext}`, cleanup: () => made.temp.remove() };
}

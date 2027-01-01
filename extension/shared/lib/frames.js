const mediabunny = () => import('../vendor/mediabunny.js');

/** Every video can have a sheet of small pictures, evenly spread over its length: 10 rows of 10, in reading order. */
export const COLUMNS = 10;
export const COUNT = COLUMNS * COLUMNS;
const WIDTH = 208;
const HEIGHT = 150;
const NEAR = 2; // seconds
const MUCH = 2 * 1024 * 1024;

/**
 * Reads small pictures from any moment of a video: a Blob, or { size, read(start, end) } with end exclusive.
 * Normally these are the complete frames (key frames), because any other frame needs everything since the last
 * complete one. Where those are far apart, and that is not much to read, the exact frame is used.
 */
export function frameReader(from, { width: most = WIDTH, height: high = HEIGHT } = {}) {
  const pictures = new Map(); // time in the file -> promise of a canvas
  let opening = null;
  let input = null;
  let closed = false;
  const open = () => {
    opening ??= (async () => {
      if (!globalThis.VideoDecoder) return null;
      const { ALL_FORMATS, CanvasSink, CustomSource, EncodedPacketSink, Input } = await mediabunny();
      if (closed) return null;
      const read = from.read ?? (async (start, end) => new Uint8Array(await from.slice(start, end).arrayBuffer()));
      input = new Input({ formats: ALL_FORMATS, source: new CustomSource({ getSize: () => from.size, prefetchProfile: 'fileSystem', handleUnhandledError: () => {}, read }) });
      const track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) return null;
      const [width, height] = [await track.getDisplayWidth(), await track.getDisplayHeight()];
      const scale = Math.min(most / width, high / height);
      return { packets: new EncodedPacketSink(track), canvases: new CanvasSink(track, { width: Math.round(width * scale), height: Math.round(height * scale), fit: 'fill' }) };
    })();
    opening.catch(() => { opening = null; });
    return opening;
  };
  return {
    /** A canvas, or null when this browser cannot decode the video. step: how far off the picture may be, in seconds. */
    async at(moment, step, duration) {
      const file = await open();
      const packet = file && (await file.packets.getKeyPacket(moment) ?? await file.packets.getFirstPacket());
      if (!packet) return null;
      const away = moment - packet.timestamp;
      const time = away > Math.max(NEAR, step) && away * (from.size / duration) < MUCH ? moment : packet.timestamp;
      if (!pictures.has(time)) {
        const picture = file.canvases.getCanvas(time).then((found) => found?.canvas ?? null);
        picture.catch(() => pictures.delete(time));
        pictures.set(time, picture);
      }
      return pictures.get(time);
    },
    close() { closed = true; input?.dispose(); },
  };
}

/** First a few pictures from all over the video, then the ones in between. */
const ORDER = [16, 8, 4, 2, 1].flatMap((stride) => Array.from({ length: Math.ceil(COUNT / stride) }, (_, i) => i * stride).filter((i) => stride === 16 || i % (stride * 2)));

/** Makes the sheet as a JPEG, or null when the video cannot be decoded. Fills tiles on the way; ready() can hold it up. */
export async function makeBoard(frames, duration, { signal, tiles = [], ready = () => {}, onProgress = () => {} } = {}) {
  const todo = ORDER.filter((i) => !tiles[i]);
  const work = async () => {
    try {
      while (todo.length) {
        await ready();
        signal?.throwIfAborted();
        const i = todo.shift();
        if (i === undefined) break;
        const tile = await frames.at(((i + 0.5) * duration) / COUNT, duration / COUNT, duration);
        if (!tile) throw null; // cannot be decoded, so the rest cannot either
        tiles[i] = tile;
        onProgress(1 - todo.length / COUNT);
      }
    } catch (err) { todo.length = 0; throw err; }
  };
  try { await Promise.all([work(), work(), work()]); } catch (err) { if (err === null) return null; throw err; }
  const { width, height } = tiles[0];
  const sheet = Object.assign(document.createElement('canvas'), { width: width * COLUMNS, height: height * COLUMNS });
  const context = sheet.getContext('2d');
  for (let i = 0; i < COUNT; i++) context.drawImage(tiles[i], (i % COLUMNS) * width, Math.floor(i / COLUMNS) * height);
  return new Promise((resolve) => { sheet.toBlob(resolve, 'image/jpeg', 0.7); });
}

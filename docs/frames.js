import { mediabunny } from './lib/media.js';
import { driverFor } from './lib/storage/index.js';

const WIDTH = 208;
const HEIGHT = 150;
const NEAR = 2; // seconds
const MUCH = 2 * 1024 * 1024;

/**
 * Small pictures from any moment of a stored video. Only the file's index and the pictures asked for are fetched.
 * Normally these are the complete frames (key frames), because any other frame needs everything since the last
 * complete one. Where those are far apart, and that is not much to fetch, the exact frame is used.
 */
export function createFrames(account, copy, video) {
  const driver = driverFor(account);
  const stop = new AbortController();
  const known = new Map(); // moment -> canvas
  const pictures = new Map(); // time in the file -> canvas
  let opening = null;
  let input = null;
  let wanted = null;
  let busy = false;
  let failures = 0;

  const open = () => {
    opening ??= (async () => {
      if (!globalThis.VideoDecoder) return null;
      const { ALL_FORMATS, CanvasSink, CustomSource, EncodedPacketSink, Input } = await mediabunny();
      if (stop.signal.aborted) return null;
      input = new Input({
        formats: ALL_FORMATS,
        source: new CustomSource({
          getSize: () => video.size, prefetchProfile: 'fileSystem', handleUnhandledError: () => {},
          read: (start, end) => driver.read(copy.file, { start, end: end - 1, signal: stop.signal }),
        }),
      });
      const track = await input.getPrimaryVideoTrack();
      if (!track || !(await track.canDecode())) return null;
      const [width, height] = [await track.getDisplayWidth(), await track.getDisplayHeight()];
      const scale = Math.min(WIDTH / width, HEIGHT / height);
      return { packets: new EncodedPacketSink(track), canvases: new CanvasSink(track, { width: Math.round(width * scale), height: Math.round(height * scale), fit: 'fill' }) };
    })();
    opening.catch(() => { opening = null; });
    return opening;
  };

  async function load(moment, step) {
    const file = await open();
    if (!file) return null;
    const packet = await file.packets.getKeyPacket(moment) ?? await file.packets.getFirstPacket();
    if (!packet) return null;
    const away = moment - packet.timestamp;
    const exact = away > Math.max(NEAR, step) && away * (video.size / video.duration) < MUCH;
    const time = exact ? moment : packet.timestamp;
    if (!pictures.has(time)) pictures.set(time, (await file.canvases.getCanvas(time))?.canvas ?? null);
    return pictures.get(time);
  }

  // One at a time. While one loads the pointer moves on, so only the latest wish is kept.
  async function work() {
    if (busy) return;
    busy = true;
    while (wanted && !stop.signal.aborted && failures < 4) {
      const { moment, step, show } = wanted;
      wanted = null;
      try {
        known.set(moment, await load(moment, step));
        failures = 0;
        show(known.get(moment), moment);
      } catch { failures++; }
    }
    busy = false;
  }

  return {
    /** Fetches the index early, so the first picture comes sooner. */
    warm: () => { open().catch(() => {}); },
    /** Calls show(canvas or null, moment), at once when the picture is already here. Later calls replace waiting ones. step: seconds until the next moment. */
    get(moment, step, show) {
      wanted = null;
      if (known.has(moment)) show(known.get(moment), moment); else { wanted = { moment, step, show }; work(); }
    },
    close() { stop.abort(new DOMException('Closed', 'AbortError')); wanted = null; input?.dispose(); },
  };
}

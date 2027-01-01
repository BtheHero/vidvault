import { COLUMNS, COUNT, frameReader, makeBoard } from './lib/frames.js';
import { addPicture } from './lib/library.js';
import { driverFor } from './lib/storage/index.js';
import { boardUrl } from './lib/thumbs.js';

const REST = 250; // ms the pointer stays before a closer picture is fetched
const made = new Map(); // video id -> pictures made during this visit, so leaving halfway loses nothing

/**
 * The pictures for the progress bar of one video. They come from the sheet stored next to it. A video without one gets
 * it while it plays. Between two pictures of the sheet, a closer one is read from the video itself.
 */
export function createFrames({ accounts, account, copy, video }) {
  const driver = driverFor(account);
  const stop = new AbortController();
  const { signal } = stop;
  const reader = frameReader({ size: video.size, read: (start, end) => driver.read(copy.file, { start, end: end - 1, signal }) });
  if (!made.has(video.id)) made.set(video.id, []);
  const tiles = made.get(video.id);
  const known = new Map(); // moment -> canvas
  let preparing = null;
  let wanted = null;
  let busy = false;
  let failures = 0;
  let turn = 0;
  let rest;

  const stored = (async () => {
    const src = await boardUrl(accounts, video);
    if (!src) return false;
    const image = Object.assign(new Image(), { src });
    await image.decode();
    const [width, height] = [image.width / COLUMNS, image.height / COLUMNS];
    for (let i = 0; i < COUNT; i++) {
      const tile = Object.assign(document.createElement('canvas'), { width, height });
      tile.getContext('2d').drawImage(image, -(i % COLUMNS) * width, -Math.floor(i / COLUMNS) * height);
      tiles[i] = tile;
    }
    return true;
  })().catch(() => false);

  const nearest = (i) => { for (let d = 1; d < COUNT; d++) if (tiles[i - d] ?? tiles[i + d]) return tiles[i - d] ?? tiles[i + d]; return null; };

  // One at a time. While one loads the pointer moves on, so only the latest wish is kept.
  async function work() {
    if (busy) return;
    busy = true;
    while (wanted && !signal.aborted && failures < 4) {
      const { moment, step, duration, show } = wanted;
      wanted = null;
      try {
        known.set(moment, await reader.at(moment, step, duration));
        failures = 0;
        show(known.get(moment));
      } catch { failures++; }
    }
    busy = false;
  }

  return {
    /** How many small pictures there are so far, and the one at (or else nearest to) a position from 0 to 1. */
    count: () => tiles.reduce((n) => n + 1, 0),
    near(part) { const i = Math.min(COUNT - 1, Math.floor(part * COUNT)); return tiles[i] ?? nearest(i); },
    /** Makes and stores the sheet if there is none. ready() resolves when the player has enough to play on. */
    prepare(duration, ready) {
      if (!duration) return;
      preparing ??= (async () => {
        if (await stored) return;
        const blob = await makeBoard(reader, duration, { signal, tiles, ready });
        if (blob) copy.board = await addPicture(account, video, blob, 'board');
      })().catch(() => {}); // only a convenience: the closer pictures still work
    },
    /** Calls show(canvas or null, rough) at once with what is here, and again when something closer arrives. */
    get(at, duration, show) {
      const mine = ++turn;
      clearTimeout(rest);
      wanted = null;
      const step = Math.max(1, duration / 300);
      const moment = Math.floor(at / step) * step;
      if (known.get(moment)) { show(known.get(moment), false); return; }
      const i = Math.min(COUNT - 1, Math.floor((at / duration) * COUNT));
      const tile = tiles[i] ?? nearest(i);
      if (tile) show(tile, !tiles[i]);
      const closer = () => { wanted = { moment, step, duration, show: (canvas) => { if (mine === turn && (canvas || !tile)) show(canvas, false); } }; work(); };
      if (!tiles[i]) closer(); else if (duration / COUNT > step) rest = setTimeout(closer, REST);
    },
    forget() { turn++; wanted = null; clearTimeout(rest); },
    close() { this.forget(); stop.abort(new DOMException('Closed', 'AbortError')); reader.close(); },
  };
}

const WINDOW = 8000; // speed is the average over the last few seconds

/** Follows how many bytes have moved. Reports speed in bytes per second and the seconds left, or null while unknown. */
export function createMeter(now = Date.now) {
  let samples = [];
  let latest = { loaded: null, total: null, estimated: false };
  return {
    update({ loaded = null, total = null, estimated = false, moved = loaded } = {}) {
      // moved: what came over the network, when that is less than what there is because some was kept from before
      latest = { loaded, total, estimated, moved };
      if (moved === null) { samples = []; return; }
      const at = now();
      // Uploads that start over, for example after a failed piece, must not count as negative speed.
      if (samples.length && moved < samples.at(-1).moved) samples = [];
      if (!samples.length || at - samples.at(-1).at >= 200) samples.push({ at, moved });
      while (samples.length > 2 && at - samples[1].at > WINDOW) samples.shift();
    },
    read() {
      const { loaded, total, moved } = latest;
      const first = samples[0];
      const time = first ? now() - first.at : 0; // up to now, so a stalled transfer slows down
      const speed = time >= 1000 ? (moved - first.moved) / time * 1000 : null;
      return { loaded, total, estimated: latest.estimated, speed, left: speed && total ? Math.max(0, total - loaded) / speed : null };
    },
  };
}

export function bytes(n) {
  if (n === null || n === undefined) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i > 1 && n < 10 ? 1 : 0)} ${units[i]}`;
}

function timeLeft(seconds) {
  if (seconds > 48 * 3600) return 'more than 2 days left';
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} min left`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} min ${Math.floor(seconds % 60)} s left`;
  return `${Math.max(1, Math.ceil(seconds))} s left`;
}

/** "120 MB of 693 MB · 5.2 MB/s · 1 min 50 s left", with whatever is known. */
export function describeTransfer({ loaded, total, estimated, speed, left }) {
  if (loaded === null || loaded === undefined) return '';
  return [
    total ? `${bytes(loaded)} of ${estimated ? 'about ' : ''}${bytes(total)}` : loaded ? bytes(loaded) : '',
    speed === null ? '' : speed < 1 ? 'waiting for data' : `${bytes(speed)}/s`,
    left === null || !speed || speed < 1 ? '' : timeLeft(left),
  ].filter(Boolean).join(' · ');
}

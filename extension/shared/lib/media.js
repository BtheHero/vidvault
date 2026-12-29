import { frameReader, makeBoard } from './frames.js';
import { imageType, readImage } from './image.js';
import { createTemp } from './temp.js';

// Large, and only needed when something is being added.
export const mediabunny = () => import('../vendor/mediabunny.js');

const OTHER = { 'video/x-msvideo': 'avi', 'video/x-flv': 'flv', 'video/x-ms-wmv': 'wmv', 'video/ogg': 'ogv', 'video/3gpp': '3gp', 'video/mpeg': 'mpg' };

/**
 * Repackages everything in an Input as MP4, or WebM where MP4 cannot hold it. Picture and sound are copied as they
 * are, never converted, so this is quick and lossless. Returns null when no container fits.
 */
export async function repackage(makeInput, { signal, onProgress = () => {}, temp: makeTemp = createTemp } = {}) {
  const { Conversion, Mp4OutputFormat, Output, StreamTarget, WebMOutputFormat } = await mediabunny();
  for (const [ext, format] of [['mp4', new Mp4OutputFormat({ fastStart: false })], ['webm', new WebMOutputFormat()]]) {
    signal?.throwIfAborted();
    const temp = await makeTemp();
    const input = await makeInput();
    // Counts what is written, which is as good as counting what was downloaded.
    let written = 0;
    const writer = temp.writable.getWriter();
    const counted = new WritableStream({
      write(chunk) { written = Math.max(written, chunk.position + chunk.data.length); return writer.write(chunk); },
      close: () => writer.close(), abort: (reason) => writer.abort(reason),
    });
    let conversion;
    const stop = () => conversion?.cancel();
    try {
      conversion = await Conversion.init({
        input, output: new Output({ format, target: new StreamTarget(counted) }), tracks: 'primary',
        copy: { mode: 'forced', shiftTolerance: Infinity }, showWarnings: false,
      });
      if (conversion.isValid && !conversion.discardedTracks.some((d) => ['video', 'audio'].includes(d.track.type))) {
        signal?.throwIfAborted();
        signal?.addEventListener('abort', stop, { once: true });
        conversion.onProgress = (p) => onProgress(p, written);
        await conversion.execute();
        return { temp, ext };
      }
      await conversion.cancel();
      await writer.abort().catch(() => {});
      await temp.remove();
    } catch (err) {
      await writer.abort().catch(() => {});
      await temp.remove();
      throw signal?.aborted ? signal.reason : err;
    } finally {
      signal?.removeEventListener('abort', stop);
      input.dispose();
    }
  }
  return null;
}

/** Looks inside a file. null means it is not something this app recognises. */
export async function inspect(blob) {
  const { ALL_FORMATS, BlobSource, Input } = await mediabunny();
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) return null;
    return {
      format: (await input.getFormat()).name, duration: await input.getDurationFromMetadata().catch(() => null) ?? await input.computeDuration(),
      width: await video.getDisplayWidth(), height: await video.getDisplayHeight(),
    };
  } catch { return null; } finally { input.dispose(); }
}

/**
 * Gets a downloaded or chosen file ready for storing: { blob, ext, details, thumbnail, board, cleanup }.
 * Pictures, MP4 and WebM stay untouched; other containers are repackaged so browsers can play them.
 */
export async function prepare(blob, { name = '', type = blob.type, signal, onStage = () => {} } = {}) {
  const picture = await imageType(blob);
  if (picture) {
    const { thumbnail, ...details } = await readImage(blob, picture);
    return { blob, ext: picture, details: { duration: null, ...details }, thumbnail, board: null, cleanup: async () => {} };
  }
  const known = await inspect(blob);
  const guess = /\.(avi|flv|wmv|ogv|3gp|mpe?g|mkv|mov|mp4|webm)$/i.exec(name)?.[1].toLowerCase() ?? OTHER[type.split(';')[0]];
  if (!known && !guess) throw new Error('That is not a video or image.');
  if (!known && /^\s*(<|\{)/.test(await blob.slice(0, 64).text())) throw new Error('The site sent a web page instead of the video.');
  const native = { MP4: 'mp4', WebM: 'webm' }[known?.format];
  let result = { blob, ext: native ?? guess ?? 'mkv', cleanup: async () => {} };
  if (known && !native) {
    onStage('Preparing the video', null);
    const { ALL_FORMATS, BlobSource, Input } = await mediabunny();
    const made = await repackage(() => new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) }), { signal, onProgress: (p) => onStage('Preparing the video', p) })
      .catch((err) => { if (signal?.aborted) throw err; return null; });
    if (made) result = { blob: await made.temp.file(), ext: made.ext, cleanup: () => made.temp.remove() };
  }
  const { format, ...details } = known ?? { duration: null, width: null, height: null };
  try {
    return { ...result, details, ...(await makePictures(result.blob, details.duration, { signal, onStage })) };
  } catch (err) { await result.cleanup(); throw err; }
}

/** The thumbnail, and the sheet of pictures for the player's progress bar. Either can be null; a video is saved without. */
export async function makePictures(blob, duration, { signal, onStage = () => {} } = {}) {
  const picture = await imageType(blob);
  if (picture) return { thumbnail: (await readImage(blob, picture)).thumbnail, board: null };
  const thumbnail = await makeThumbnail(blob).catch(() => null);
  let board = null;
  if (duration) {
    const stage = 'Making preview pictures';
    onStage(stage, 0);
    const limit = AbortSignal.timeout(90_000);
    const frames = frameReader(blob);
    board = await makeBoard(frames, duration, { signal: signal ? AbortSignal.any([signal, limit]) : limit, onProgress: (p) => onStage(stage, p) }).catch(() => null);
    frames.close();
  }
  signal?.throwIfAborted();
  return { thumbnail, board };
}

/** A frame from near the start, as a small JPEG. */
export async function makeThumbnail(blob) {
  const src = URL.createObjectURL(blob);
  const video = Object.assign(document.createElement('video'), { muted: true, preload: 'auto', playsInline: true });
  const when = (event) => new Promise((resolve, reject) => {
    video.addEventListener(event, resolve, { once: true });
    video.addEventListener('error', () => reject(new Error('This browser cannot play the video.')), { once: true });
    setTimeout(() => reject(new Error('Timed out.')), 20_000);
  });
  try {
    const loaded = when('loadeddata');
    video.src = src;
    await loaded;
    const seeked = when('seeked');
    video.currentTime = Math.min(10, (Number.isFinite(video.duration) ? video.duration : 10) * 0.15);
    await seeked;
    if (!video.videoWidth) return null;
    const scale = Math.min(1, 480 / video.videoWidth);
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(video.videoWidth * scale), height: Math.round(video.videoHeight * scale) });
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.8); });
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(src);
  }
}

import { mediabunny } from './media.js';
import { createTemp } from './temp.js';
import { sleep } from './util.js';

/*
 * Removes parts of a video without converting it: the picture and sound that stay are copied as they are. That is quick
 * and loses no quality, but a part can only begin at a complete frame (a key frame), usually found every few seconds.
 */

const LATE = 24; // frames can be stored this far out of order

/** 3725.4 -> 1:02:05.4 */
export function stamp(seconds) {
  const tenths = Math.round(seconds * 10);
  const s = Math.floor(tenths / 10);
  const [hours, minutes] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(s % 60).padStart(2, '0')}.${tenths % 10}`;
}
/** The other way round, or null. Also takes plain seconds. */
export function parseStamp(text) {
  if (!/^\s*(\d+:){0,2}\d+([.,]\d+)?\s*$/.test(text)) return null;
  return text.trim().replace(',', '.').split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
}

/** Sorted, without overlaps, within the video. */
export function tidy(cuts, duration) {
  const all = [];
  for (const cut of cuts.map((c) => ({ start: Math.max(0, c.start), end: Math.min(duration, c.end) })).filter((c) => c.end > c.start).sort((a, b) => a.start - b.start)) {
    if (all.length && cut.start <= all.at(-1).end) all.at(-1).end = Math.max(all.at(-1).end, cut.end); else all.push(cut);
  }
  return all;
}
/** What stays when the cuts are gone. */
export function keptParts(cuts, duration) {
  const parts = [];
  let at = 0;
  for (const { start, end } of [...tidy(cuts, duration), { start: duration, end: duration }]) {
    if (start - at > 0.05) parts.push({ start: at, end: start });
    at = end;
  }
  return parts;
}

const PIECE = 4 * 1024 * 1024;
const AHEAD = 3;
/** Fetches a file in larger pieces, a few at a time and ahead of need, because each request to a storage service is slow to start. */
export function readAhead(read, size) {
  const pieces = new Map();
  const piece = (i) => {
    if (!pieces.has(i)) {
      const data = read(i * PIECE, Math.min(size, (i + 1) * PIECE));
      data.catch(() => pieces.delete(i));
      pieces.set(i, data);
    }
    return pieces.get(i);
  };
  return async (start, end) => {
    const [first, last] = [Math.floor(start / PIECE), Math.floor((end - 1) / PIECE)];
    for (let i = first; i <= last + AHEAD && i * PIECE < size; i++) piece(i).catch(() => {});
    // Sound and picture can be a little apart in the file, so some of what was read before stays.
    for (const i of pieces.keys()) if (i < first - 2 || i > last + AHEAD + 2) pieces.delete(i);
    const out = new Uint8Array(end - start);
    for (let i = first; i <= last; i++) {
      const from = i * PIECE;
      const data = await piece(i);
      out.set(data.subarray(Math.max(0, start - from), end - from), Math.max(0, from - start));
    }
    return out;
  };
}

/**
 * Opens a stored video. from: { size, read(start, end) } with end exclusive. ahead: read ahead, for going through all of it.
 * Throws when it is not a kind that can be cut.
 */
export async function openForCutting(from, { signal, ahead = false } = {}) {
  const { ALL_FORMATS, CustomSource, Input } = await mediabunny();
  const read = async (start, end) => {
    for (let attempt = 1; ; attempt++) {
      try { return await from.read(start, end); } catch (err) {
        if (signal?.aborted || attempt === 4 || err.timeLimit) throw err;
        await sleep(500 * 2 ** attempt);
      }
    }
  };
  const input = new Input({ formats: ALL_FORMATS, source: new CustomSource({ getSize: () => from.size, prefetchProfile: ahead ? 'none' : 'fileSystem', handleUnhandledError: () => {}, read: ahead ? readAhead(read, from.size) : read }) });
  return cuttable(input);
}

/** The same for a Mediabunny Input. Closing it closes the Input. */
export async function cuttable(input) {
  const { EncodedPacketSink } = await mediabunny();
  let video;
  try { video = await input.getPrimaryVideoTrack(); } catch (err) {
    input.dispose();
    if (err.name === 'UnsupportedInputFormatError' || /format/i.test(err.message)) throw new Error('This kind of video file cannot be cut.');
    throw err;
  }
  if (!video) { input.dispose(); throw new Error('This file has no picture to cut.'); }
  const packets = new EncodedPacketSink(video);
  return {
    input, video, packets,
    /** The complete frames around a moment, in seconds: { before, after }. after is null past the last one. */
    async keys(moment) {
      const before = await packets.getKeyPacket(moment, { metadataOnly: true }) ?? await packets.getFirstKeyPacket({ metadataOnly: true });
      const after = await packets.getNextKeyPacket(before, { metadataOnly: true });
      return { before: before.timestamp, after: after?.timestamp ?? null };
    },
    close: () => input.dispose(),
  };
}

/** Writes the kept parts one after the other into a new file: { temp, ext, duration }. */
export async function writeParts(file, parts, { signal, onProgress = () => {}, temp: makeTemp = createTemp } = {}) {
  const { EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, Mp4OutputFormat, Output, StreamTarget, WebMOutputFormat } = await mediabunny();
  const { input, video, packets } = file;
  const audio = await input.getPrimaryAudioTrack();
  const [videoCodec, audioCodec] = [await video.getCodec(), await audio?.getCodec()];
  const fits = (format) => format.getSupportedVideoCodecs().includes(videoCodec) && (!audio || format.getSupportedAudioCodecs().includes(audioCodec));
  const formats = [['mp4', new Mp4OutputFormat({ fastStart: false })], ['webm', new WebMOutputFormat()]];
  if ((await input.getFormat()).name === 'WebM') formats.reverse();
  const [ext, format] = formats.find(([, f]) => fits(f)) ?? [];
  if (!format) throw new Error('This kind of video file cannot be cut.');

  const temp = await makeTemp();
  const output = new Output({ format, target: new StreamTarget(temp.writable) });
  try {
    const pictures = new EncodedVideoPacketSource(videoCodec);
    output.addVideoTrack(pictures, { rotation: await video.getRotation() });
    const pictureMeta = { decoderConfig: await video.getDecoderConfig() };
    const sound = audio && new EncodedAudioPacketSource(audioCodec);
    const soundPackets = audio && new EncodedPacketSink(audio);
    const soundMeta = audio && { decoderConfig: await audio.getDecoderConfig() };
    if (sound) output.addAudioTrack(sound);
    await output.start();

    const total = parts.reduce((sum, p) => sum + p.end - p.start, 0);
    let at = 0; // where the next part goes in the new file
    for (const part of parts) {
      const first = await packets.getKeyPacket(part.start + 0.001, { verifyKeyPackets: true }) ?? await packets.getFirstKeyPacket({ verifyKeyPackets: true });
      const from = part.start === 0 ? Math.min(0, first.timestamp) : first.timestamp;
      const move = at - from;
      let end = part.end;
      let next = sound && (await soundPackets.getPacket(from) ?? await soundPackets.getFirstPacket());
      while (next && next.timestamp < from - 0.001) next = await soundPackets.getNextPacket(next);
      // Sound and picture are written side by side, so that the file plays smoothly and little has to wait in memory.
      const addSound = async (until) => {
        while (next && next.timestamp < until) {
          await sound.add(next.clone({ timestamp: Math.max(0, next.timestamp + move) }), soundMeta);
          next = await soundPackets.getNextPacket(next);
        }
      };
      const addPicture = async (packet) => {
        signal?.throwIfAborted();
        await addSound(Math.min(packet.timestamp, end));
        await pictures.add(packet.clone({ timestamp: packet.timestamp + move }), pictureMeta);
        end = Math.max(end, packet.timestamp + packet.duration);
        onProgress(Math.min(1, (at + Math.max(0, packet.timestamp - from)) / total));
      };
      // Frames are stored in the order they are decoded. One from after the end only comes along if one before the end needs it.
      let waiting = [];
      for (let packet = first; packet && waiting.length < LATE; packet = await packets.getNextPacket(packet)) {
        if (packet.timestamp < first.timestamp) continue; // needs a frame that is gone
        if (packet.timestamp >= part.end - 0.001) { waiting.push(packet); continue; }
        for (const early of waiting) await addPicture(early);
        waiting = [];
        await addPicture(packet);
      }
      await addSound(end);
      at += end - from;
    }
    pictures.close();
    sound?.close();
    await output.finalize();
    return { temp, ext, duration: at };
  } catch (err) {
    await output.cancel().catch(() => {});
    await temp.remove();
    throw signal?.aborted ? signal.reason : err;
  }
}

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const WEB_VIDEO = new Set(['h264', 'vp8', 'vp9', 'av1']);
const MP4_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac']);
const WEBM_AUDIO = new Set(['opus', 'vorbis']);
const WEB_PIXELS = /^(yuvj?420p|yuv420p10le|nv12)$/;

function run(bin, args, { signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let out = '';
    let err = '';
    if (onLine) readline.createInterface({ input: child.stdout }).on('line', onLine);
    else child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (e) => reject(e.code === 'ENOENT' ? new Error(`${bin} is not installed on the server. See the README.`) : e));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split('\n').at(-1) || `${bin} stopped with code ${code}`))));
  });
}

export async function probe(filePath, config, signal) {
  let data;
  try {
    data = JSON.parse(await run(config.ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', `file:${filePath}`], { signal }));
  } catch (err) {
    if (signal?.aborted || /not installed/.test(err.message)) throw err;
    throw new Error('The downloaded file is not a video.');
  }
  const video = data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) throw new Error('The downloaded file has no picture.');
  const audio = data.streams.find((s) => s.codec_type === 'audio');
  const turned = Math.abs(video.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
  return {
    format: data.format.format_name,
    duration: Number(data.format.duration) || Number(video.duration) || null,
    width: turned ? video.height : video.width,
    height: turned ? video.width : video.height,
    videoCodec: video.codec_name,
    pixels: video.pix_fmt,
    audioCodec: audio?.codec_name ?? null,
  };
}

/** True when the index sits before the media data, so playback can start without a second round trip. */
export async function isFastStart(filePath) {
  const file = await fs.promises.open(filePath);
  try {
    const { size } = await file.stat();
    const head = Buffer.alloc(16);
    for (let offset = 0; offset < size;) {
      await file.read(head, 0, 16, offset);
      const type = head.toString('latin1', 4, 8);
      if (type === 'moov') return true;
      if (type === 'mdat') return false;
      let length = head.readUInt32BE(0);
      if (length === 1) length = Number(head.readBigUInt64BE(8));
      if (length < 8) return false;
      offset += length;
    }
    return false;
  } finally {
    await file.close();
  }
}

/** Returns a file browsers can play and seek in: as is if possible, else repackaged, else converted. */
export async function makePlayable(filePath, dir, config, { signal, report }) {
  const info = await probe(filePath, config, signal);
  const isMp4 = /mp4|mov/.test(info.format);
  const isWebm = /webm/.test(info.format);
  const pictureOk = WEB_VIDEO.has(info.videoCodec) && WEB_PIXELS.test(info.pixels ?? '');
  const webmReady = isWebm && ['vp8', 'vp9', 'av1'].includes(info.videoCodec) && (!info.audioCodec || WEBM_AUDIO.has(info.audioCodec));
  const mp4Audio = !info.audioCodec || MP4_AUDIO.has(info.audioCodec);

  if (webmReady && info.duration) return { filePath, ext: 'webm', mime: 'video/webm', ...info };
  if (isMp4 && pictureOk && mp4Audio && (await isFastStart(filePath))) return { filePath, ext: 'mp4', mime: 'video/mp4', ...info };

  const toWebm = webmReady; // e.g. a browser recording with no duration in its header
  const convertPicture = !toWebm && (!pictureOk || info.videoCodec === 'vp8');
  if (convertPicture && !config.transcode) {
    return { filePath, ext: path.extname(filePath).slice(1).replace('bin', 'mp4') || 'mp4', mime: 'video/mp4', ...info };
  }
  const output = path.join(dir, `playable.${toWebm ? 'webm' : 'mp4'}`);
  const stage = convertPicture ? 'Converting for browsers' : 'Preparing for playback';
  report(stage, null);
  const args = ['-nostdin', '-y', '-v', 'error', '-progress', 'pipe:1', '-i', `file:${filePath}`, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1'];
  if (convertPicture) args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2');
  else args.push('-c:v', 'copy');
  if (toWebm || mp4Audio) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '192k');
  if (!toWebm) args.push('-movflags', '+faststart');
  args.push(`file:${output}`);
  await run(config.ffmpeg, args, {
    signal,
    onLine(line) {
      const at = /^out_time_us=(\d+)/.exec(line);
      if (at && info.duration) report(stage, Math.min(1, Number(at[1]) / 1e6 / info.duration));
    },
  });
  const after = await probe(output, config, signal);
  return { filePath: output, ext: toWebm ? 'webm' : 'mp4', mime: toWebm ? 'video/webm' : 'video/mp4', ...after };
}

export async function makeThumbnail({ filePath, sourceImage, duration, output, config, signal }) {
  const frame = (input, extra = []) => run(config.ffmpeg, ['-nostdin', '-y', '-v', 'error', ...extra, '-i', `file:${input}`,
    '-frames:v', '1', '-vf', 'scale=640:-2:force_original_aspect_ratio=decrease', '-q:v', '4', `file:${output}`], { signal });
  const made = () => fs.promises.stat(output).then((s) => s.size > 0, () => false);
  const attempts = [
    ...(sourceImage ? [() => frame(sourceImage)] : []),
    () => frame(filePath, ['-ss', String(Math.min((duration ?? 0) * 0.15, 60))]),
    () => frame(filePath),
  ];
  for (const attempt of attempts) {
    try {
      await attempt();
      if (await made()) return true;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }
  return false; // a missing thumbnail is no reason to lose the video
}

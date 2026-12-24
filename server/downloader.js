import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { assertPublic, cookieHeader, netscapeCookies } from './net.js';

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi|flv|ogv|3gp|wmv|mpg|mpeg|ts)$/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const MAX_RESUMES = 5;

class NotAVideo extends Error {}

/**
 * Tries each candidate in order until one gives a file.
 * Candidate modes:
 *   direct - url is a video file
 *   stream - url is an HLS or DASH playlist
 *   site   - url is a page yt-dlp has a dedicated extractor for
 *   page   - url is any page; yt-dlp searches it for embedded video
 *   auto   - find out by looking at the url
 */
export async function download({ candidates, cookies, userAgent, dir, signal, report, config }) {
  const errors = [];
  const ctx = { cookies, userAgent: userAgent || USER_AGENT, dir, signal, report, config };
  let isList = false;
  for (const candidate of candidates.flatMap(expand)) {
    signal.throwIfAborted();
    if (isList && candidate.mode === 'page') continue;
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.mkdir(dir, { recursive: true });
    try {
      await assertPublic(candidate.url, config);
      return candidate.mode === 'direct' ? await direct(candidate, ctx) : await ytdlp(candidate, ctx);
    } catch (err) {
      if (signal.aborted) throw err;
      if (err.fatal) throw err;
      isList ||= Boolean(err.isList);
      errors.push({ mode: candidate.mode, message: err.message, dull: err instanceof NotAVideo || /Unsupported URL|No suitable extractor/i.test(err.message) });
    }
  }
  // Prefer the message that says something about this video over "unsupported" noise.
  throw new Error((errors.find((e) => !e.dull) ?? errors.at(-1))?.message.replace(/^No suitable extractor.*/, 'No video was found at this address.') ?? 'Nothing to download.');
}

function expand(candidate) {
  if (candidate.mode !== 'auto') return [candidate];
  const { pathname } = new URL(candidate.url);
  if (/\.(m3u8|mpd)$/i.test(pathname)) return [{ ...candidate, mode: 'stream' }];
  return ['direct', 'site', 'page'].map((mode) => ({ ...candidate, mode }));
}

async function request(url, headers, { cookies, signal, config }) {
  for (let hop = 0; hop < 10; hop++) {
    await assertPublic(url, config);
    const cookie = cookieHeader(url, cookies);
    const res = await fetch(url, { headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }, redirect: 'manual', signal });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return res;
    await res.body?.cancel();
    url = new URL(location, url).href;
  }
  throw new Error('The site redirected too many times.');
}

async function direct({ url, referer }, ctx) {
  const { signal, report, config, dir } = ctx;
  const filePath = path.join(dir, 'video.bin');
  const headers = { 'User-Agent': ctx.userAgent, Accept: '*/*', ...(referer ? { Referer: referer } : {}) };
  let received = 0;
  let total = null;

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await request(url, received ? { ...headers, Range: `bytes=${received}-` } : headers, ctx);
      if (!res.ok) {
        await res.body?.cancel();
        throw Object.assign(new Error(`The site refused the download (HTTP ${res.status}).`), { final: res.status < 500 });
      }
      if (received && res.status !== 206) received = 0; // the server ignored Range, start over
      if (!received) {
        const type = res.headers.get('content-type') || '';
        const looksLikeVideo = /^(video|audio)\//i.test(type) || (/octet-stream|^$/i.test(type) && !MANIFEST_TYPE.test(type)) || (VIDEO_EXT.test(new URL(url).pathname) && !/^text\//i.test(type));
        if (!looksLikeVideo || MANIFEST_TYPE.test(type)) {
          await res.body?.cancel();
          if (MANIFEST_TYPE.test(type)) return await ytdlp({ url, referer, mode: 'stream' }, ctx);
          throw Object.assign(new NotAVideo('No video was found at this address.'), { final: true });
        }
        total = Number(res.headers.get('content-length')) || null;
      }
      const counter = new Transform({
        transform(chunk, _enc, done) {
          received += chunk.length;
          if (received > config.maxBytes) return done(tooBig(config));
          report('Downloading', total ? received / total : null);
          done(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(filePath, { flags: received ? 'a' : 'w' }), { signal });
      if (total && received < total) throw new Error('The connection closed early.');
      return { filePath, info: { title: null } };
    } catch (err) {
      if (signal.aborted || err.final || err.fatal || err.statusCode || attempt >= MAX_RESUMES) throw err;
      // What reached the disk is what we can resume from.
      received = (await fs.promises.stat(filePath).catch(() => null))?.size ?? 0;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}

const tooBig = (config) => Object.assign(new Error(`The video is larger than the ${Math.round(config.maxBytes / 1024 ** 3)} GB limit.`), { fatal: true });

async function ytdlp({ url, referer, mode }, { cookies, userAgent, dir, signal, report, config }) {
  const args = [
    '--ignore-config', '--no-playlist',
    // On a known site, a list page (channel, feed, playlist) is an error: never guess which video was meant.
    '--playlist-items', mode === 'site' ? '0' : '1', '--newline', '--no-colors', '--no-warnings', '--progress',
    '--progress-template', 'download:@@ %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.fragment_index)s %(progress.fragment_count)s',
    '--js-runtimes', `node:${process.execPath}`,
    '--ffmpeg-location', config.ffmpeg,
    '--max-filesize', String(config.maxBytes),
    '--concurrent-fragments', '4', '--retries', '5', '--fragment-retries', '10', '--socket-timeout', '30',
    // Best picture up to the limit, preferring codecs every browser can play.
    '-S', `res:${config.maxHeight},vcodec:h264,acodec:aac`,
    '--merge-output-format', 'mp4/mkv',
    '--write-info-json', '--write-thumbnail',
    '-P', dir, '-o', 'video.%(ext)s',
  ];
  if (mode === 'stream') args.push('--ies', 'generic');
  if (mode === 'site') args.push('--ies', 'default,-generic');
  if (referer) args.push('--add-headers', `Referer:${referer.replace(/[\r\n]/g, '')}`);
  if (mode === 'stream') args.push('--user-agent', userAgent.replace(/[\r\n]/g, ''));
  if (cookies?.length) {
    const jar = path.join(dir, 'cookies.txt');
    await fs.promises.writeFile(jar, netscapeCookies(cookies), { mode: 0o600 });
    args.push('--cookies', jar);
  }
  args.push('--', url);

  report('Finding the video', null);
  const child = spawn(config.ytdlp, args, { stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGTERM' });
  let lastError = '';
  let part = 0;
  let previous = 0;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.startsWith('@@ ')) {
      const [done, total, estimate, fragment, fragments] = line.slice(3).split(' ').map((v) => Number(v) || 0);
      const size = total || estimate;
      let ratio = fragments ? fragment / fragments : size ? done / size : null;
      if (ratio !== null) {
        if (ratio < previous - 0.5) part++; // picture and sound arrive as separate files
        previous = ratio;
        ratio = Math.min(ratio, 1);
      }
      report(part ? 'Downloading sound' : 'Downloading', ratio);
    } else if (line.startsWith('[Merger]')) report('Joining picture and sound', null);
  });
  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    if (line.startsWith('ERROR:')) lastError = line.slice(6).trim();
  });
  const code = await new Promise((resolve, reject) => {
    child.on('error', (err) => reject(err.code === 'ENOENT'
      ? Object.assign(new Error('yt-dlp is not installed on the server. See the README.'), { fatal: true }) : err));
    child.on('close', resolve);
  });
  signal.throwIfAborted();
  const files = (await fs.promises.readdir(dir)).filter((f) => f.startsWith('video.'));
  const media = files.filter((f) => !/\.(json|part|ytdl|jpe?g|png|webp|gif|vtt|srt|image)$/i.test(f));
  if (code !== 0 && !(media.length && /thumbnail/i.test(lastError))) throw new Error(tidy(lastError) || `yt-dlp stopped with code ${code}.`);
  if (!media.length && mode === 'site' && !lastError) {
    throw Object.assign(new Error('This address lists several videos. Open the one you want and save it from there.'), { isList: true });
  }
  if (!media.length) throw new Error(lastError ? tidy(lastError) : 'No video was downloaded. It may be over the size limit.');
  const sizes = await Promise.all(media.map(async (f) => ({ f, size: (await fs.promises.stat(path.join(dir, f))).size })));
  sizes.sort((a, b) => b.size - a.size);
  const thumb = files.find((f) => /\.(jpe?g|png|webp)$/i.test(f));
  let info = {};
  try { info = JSON.parse(await fs.promises.readFile(path.join(dir, 'video.info.json'), 'utf8')); } catch { /* optional */ }
  return {
    filePath: path.join(dir, sizes[0].f),
    info: {
      // For a bare playlist yt-dlp only knows the file name, which is a worse title than the page's.
      title: mode === 'stream' ? null : info.title ?? null,
      description: mode === 'site' ? (info.description ?? '').slice(0, 5000) : '',
      thumbPath: thumb ? path.join(dir, thumb) : null,
    },
  };
}

function tidy(message) {
  if (/DRM/i.test(message)) return 'This video is protected with DRM and cannot be saved.';
  if (/Unsupported URL/i.test(message)) return 'No video was found at this address.';
  if (/sign in|log ?in|cookies/i.test(message)) return `The site wants a login. Save it with the extension and turn on "Use my login for this site". (${message.split(/[.;]/)[0]})`;
  return message.replace(/; please report this issue.*/is, '').slice(0, 400);
}

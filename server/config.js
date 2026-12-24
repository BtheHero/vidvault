import path from 'node:path';
import fs from 'node:fs';

const env = process.env;

export function loadConfig(overrides = {}) {
  const port = Number(env.PORT || 8080);
  const config = {
    port,
    host: env.HOST || '0.0.0.0',
    dataDir: path.resolve(env.DATA_DIR || './data'),
    // Address people type in the browser. Used for the Google sign-in redirect and Secure cookies.
    publicUrl: (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    password: env.APP_PASSWORD || null,
    trustProxy: env.TRUST_PROXY === '1',
    ytdlp: env.YTDLP_PATH || 'yt-dlp',
    ffmpeg: env.FFMPEG_PATH || 'ffmpeg',
    ffprobe: env.FFPROBE_PATH || 'ffprobe',
    maxHeight: Number(env.MAX_HEIGHT || 1080),
    maxBytes: Number(env.MAX_VIDEO_GB || 20) * 1024 ** 3,
    concurrency: Number(env.MAX_PARALLEL_JOBS || 2),
    // Convert codecs browsers can't play (e.g. HEVC, MPEG-4 ASP) to H.264. Slow on small machines.
    transcode: env.TRANSCODE !== '0',
    // By default the server refuses to download from private/loopback addresses.
    allowPrivateUrls: env.ALLOW_PRIVATE_URLS === '1',
    logger: true,
    ...overrides,
  };
  config.tmpDir = path.join(config.dataDir, 'tmp');
  config.thumbDir = path.join(config.dataDir, 'thumbs');
  config.localDir = path.join(config.dataDir, 'videos');
  for (const dir of [config.dataDir, config.tmpDir, config.thumbDir, config.localDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return config;
}

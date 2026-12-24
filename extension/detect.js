/* Pure functions that decide what a network request, playlist or page holds. No browser APIs, so they can be unit tested. */

const VIDEO_FILE = /\.(mp4|m4v|webm|mov|mkv|avi|flv|ogv|3gp|wmv)$/i;
const FRAGMENT = /\.(ts|m4s|m4f|cmfv|cmfa|m4a|aac|vtt|key|init)$/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const MIN_BYTES = 200 * 1024;

/** Returns { kind: 'stream' | 'direct', size, weak } or null when the response is not a whole video. */
export function classify({ url, type, contentType = '', length = null, contentRange = '' }) {
  let path;
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    // YouTube's media servers only hand out signed fragments, which are not a video on their own.
    if (parsed.hostname.endsWith('.googlevideo.com')) return null;
    path = parsed.pathname;
  } catch { return null; }
  if (MANIFEST_TYPE.test(contentType) || (/\.(m3u8|mpd)$/i.test(path) && !/^text\/html/i.test(contentType))) return { kind: 'stream', size: null, weak: false };
  if (FRAGMENT.test(path) || /mp2t/i.test(contentType)) return null;
  const isVideo = /^video\//i.test(contentType) || (VIDEO_FILE.test(path) && !/^(text|image)\//i.test(contentType));
  if (!isVideo) return null;
  const total = /\/(\d+)$/.exec(contentRange);
  const size = total ? Number(total[1]) : length;
  if (size !== null && size < MIN_BYTES) return null;
  // Scripts that fetch video themselves usually fetch pieces of it.
  return { kind: 'direct', size, weak: type === 'xmlhttprequest' };
}

/** Finds a master playlist's variants and spots DRM. */
export function readManifest(text, url) {
  if (/<MPD[\s>]/.test(text)) {
    return { variants: [], drm: /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|9a04f079-9840-4286-ab92-e65be0885f95|94ce86fb-07ff-4f43-adb8-93d2fa968ca2/i.test(text) };
  }
  const lines = text.split(/\r?\n/);
  const variants = [];
  const add = (value) => { try { variants.push(new URL(value, url).href); } catch { /* malformed line */ } };
  lines.forEach((line, i) => {
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const next = lines.slice(i + 1).find((l) => l.trim() && !l.startsWith('#'));
      if (next) add(next.trim());
    } else if (line.startsWith('#EXT-X-MEDIA') || line.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
      const uri = /URI="([^"]+)"/.exec(line);
      if (uri) add(uri[1]);
    }
  });
  const drm = /#EXT-X-(SESSION-)?KEY:.*(KEYFORMAT="(com\.apple\.streamingkeydelivery|urn:uuid:edef8ba9|com\.microsoft\.playready)|METHOD=SAMPLE-AES-C)/i.test(text);
  return { variants, drm };
}

/** Items worth showing: no variants of a listed master, no guesses when something certain exists. */
export function visibleItems(items) {
  const variants = new Set(items.flatMap((i) => i.variants ?? []));
  const list = items.filter((i) => !variants.has(i.url));
  const certain = list.filter((i) => !i.weak);
  return (certain.length ? certain : list).sort((a, b) => b.at - a.at);
}

/**
 * What to try, best first.
 * video: { src, frameUrl, duration } of a player on the page, or null for "whatever is on this page".
 * Files that are only guessed to belong to the player carry its length, to be checked while saving.
 */
export function planCandidates({ video, items }) {
  const candidates = [];
  const add = (candidate) => { if (/^https?:/.test(candidate.url ?? '') && !candidates.some((c) => c.url === candidate.url)) candidates.push(candidate); };
  const usable = visibleItems(items).filter((i) => !i.drm);
  const src = video?.src;
  if (src) add(usable.find((i) => i.url === src) ?? { kind: classify({ url: src, type: 'media' })?.kind ?? 'direct', url: src, referer: video.frameUrl });
  // A player's own frame is the best clue to which of the page's files it is playing, then the newest file.
  const near = (i) => (video && i.frameUrl === video.frameUrl ? 1 : 0);
  // A playlist is the whole video; a plain file next to it is often an advert or a preview.
  const whole = (i) => (i.kind === 'stream' ? 1 : 0);
  for (const item of [...usable].sort((a, b) => near(b) - near(a) || whole(b) - whole(a))) add({ ...item, length: video?.duration ?? null });
  return candidates.slice(0, 5);
}

/** Looks for a video's address in a page's source: metadata first, then anything that looks like a file. */
export function findInPage(html, pageUrl) {
  const found = [];
  const add = (raw) => {
    try {
      const url = new URL(raw.replace(/\\u002f/gi, '/').replace(/\\\//g, '/').replace(/&amp;/g, '&'), pageUrl).href;
      const kind = classify({ url, type: 'media' })?.kind;
      if (kind && !found.some((f) => f.url === url)) found.push({ kind, url, referer: pageUrl });
    } catch { /* not an address */ }
  };
  for (const [tag] of html.matchAll(/<meta\b[^>]*(?:og:video|twitter:player:stream)[^>]*>/gi)) { const m = /content=["']([^"']+)/i.exec(tag); if (m) add(m[1]); }
  for (const [, url] of html.matchAll(/"contentUrl"\s*:\s*"([^"]+)"/g)) add(url);
  for (const [, url] of html.matchAll(/<(?:video|source)\b[^>]*?\bsrc=["']([^"']+)/gi)) add(url);
  for (const [, url] of html.matchAll(/["']((?:https?:|\\?\/)[^"'\s<>]+?\.(?:m3u8|mpd|mp4|webm)(?:\?[^"'\s<>]*)?)["']/gi)) add(url);
  return found.slice(0, 5);
}

export const cleanTitle = (title) => (title ?? '').replace(/^\(\d+\+?\)\s*/, '').trim().slice(0, 300);

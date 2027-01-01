import { IMAGE_MIME } from './image.js';
import { driverFor, rankAccounts } from './storage/index.js';
import { exclusive, randomId, steadyId } from './util.js';

/*
 * There is no central database. Each storage account describes itself:
 *   Some title [Ab3dE6gH9k].mp4     a video or image; the code in brackets is its id
 *   [Ab3dE6gH9k].jpg                its thumbnail
 *   [Ab3dE6gH9k].frames.jpg         a sheet of small pictures for the player's progress bar
 *   vidvault-index.json             titles, tags and so on, by id
 * The file list is the truth about what exists. If the index is lost or two devices overwrite each
 * other's changes, videos still show up, with the title taken from the file name.
 * Videos and images that were put in the folder by hand are shown too. They get an id made from the service's own.
 * Images are kept and treated the same way, with kind 'image'. What this code calls a video can be either.
 */
const INDEX = 'vidvault-index.json';
const NAME = /^(.*?) ?\[([A-Za-z0-9]{10})\]\.([a-z0-9]{2,4})$/;
const BOARD = /^\[([A-Za-z0-9]{10})\]\.frames\.jpg$/;
const MIME = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', ...IMAGE_MIME };
const MEDIA = /^(.*)\.(mp4|m4v|webm|mov|mkv|avi|wmv|mpe?g|3gp|ogv|jpe?g|png|gif|webp|avif|hei[cf]|bmp|svg)$/i;
const SAME = { m4v: 'mp4', mpeg: 'mpg', jpeg: 'jpg', heif: 'heic' };
const kindOf = (ext) => (Object.hasOwn(IMAGE_MIME, ext) ? 'image' : 'video');

/** A name that is safe on every service and still recognisable when browsing the cloud drive. */
export function fileName(title, id, ext) {
  const base = title.normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f[\]]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${Array.from(base || (kindOf(ext) === 'image' ? 'Image' : 'Video')).slice(0, 80).join('').trim()} [${id}].${ext}`;
}

/** What a file holds: { id, title, ext, found }, or null. found: it was not stored by VidVault. */
function identify(file) {
  const [, title, id, ext] = NAME.exec(file.name) ?? [];
  if (id) return ext === 'jpg' && !title ? null : { id, title, ext, found: false }; // a thumbnail has no title
  if (BOARD.test(file.name)) return null;
  const [, name, end] = MEDIA.exec(file.name) ?? [];
  if (!end) return null;
  const same = end.toLowerCase();
  return { id: steadyId(file.id), title: name, ext: SAME[same] ?? same, found: true };
}

async function readIndex(driver, files) {
  const entries = {};
  for (const file of files.filter((f) => f.name === INDEX)) {
    const text = new TextDecoder().decode(await driver.read(file.id)); // failing here stops the caller from overwriting it
    try {
      for (const [id, entry] of Object.entries(JSON.parse(text).videos)) if (!entries[id] || entry.updatedAt > entries[id].updatedAt) entries[id] = entry;
    } catch { /* damaged: the file names still say what is there */ }
  }
  return entries;
}

/**
 * Everything in one account. videos: [{ id, title, ..., file, thumb, board, found }], and others: how many more videos and
 * images there are outside VidVault's folder. Those are only included when the person chose so (account.everything).
 */
export async function lookInto(account) {
  const driver = driverFor(account);
  const files = (await driver.list()).sort((a, b) => Number(a.outside ?? false) - Number(b.outside ?? false));
  const entries = await readIndex(driver, files);
  const thumbs = new Map();
  const boards = new Map();
  const videos = [];
  for (const file of files) {
    const match = NAME.exec(file.name);
    if (match?.[3] === 'jpg' && !match[1]) thumbs.set(match[2], file.id);
    const sheet = BOARD.exec(file.name);
    if (sheet) boards.set(sheet[1], file.id);
  }
  const seen = new Set();
  let others = 0;
  for (const file of files) {
    const known = identify(file);
    if (!known || seen.has(known.id)) continue; // the same video twice in one account
    const { id, title, ext, found } = known;
    if (found && file.outside && !account.everything) { others++; continue; }
    seen.add(id);
    videos.push({
      title: title || 'Untitled', description: '', tags: [], favorite: false, pageUrl: null, duration: null, width: null, height: null, createdAt: file.at ?? 0, updatedAt: 0,
      ...entries[id], id, size: file.size, ext, kind: kindOf(ext), mime: MIME[ext] ?? 'video/mp4', file: file.id, thumb: thumbs.get(id) ?? null, board: boards.get(id) ?? null, ...(found && { found }),
    });
  }
  return { videos, others };
}
export const readAccount = async (account) => (await lookInto(account)).videos;

/** Combines accounts into one gallery. The same id in two accounts is one video with two copies. */
export function mergeAccounts(perAccount) {
  const byId = new Map();
  for (const { account, videos } of perAccount) {
    for (const { file, thumb, board, found, ...video } of videos) {
      const known = byId.get(video.id);
      const copies = [...(known?.copies ?? []), { accountId: account.id, file, thumb, board, ...(found && { found }) }];
      byId.set(video.id, { ...(known && known.updatedAt >= video.updatedAt ? known : video), copies });
    }
  }
  return [...byId.values()];
}

const FIELDS = ['title', 'description', 'tags', 'favorite', 'pageUrl', 'duration', 'width', 'height', 'createdAt', 'updatedAt'];
const entryOf = (video) => Object.fromEntries(FIELDS.map((f) => [f, video[f]]));

/** Reads the newest index, applies the change and writes it back. */
export function updateIndex(account, change) {
  return exclusive(`index:${account.id}`, async () => {
    const driver = driverFor(account);
    const files = await driver.list();
    const old = files.filter((f) => f.name === INDEX && !f.outside);
    const videos = await readIndex(driver, files);
    change(videos);
    const blob = new Blob([JSON.stringify({ version: 1, videos })], { type: 'application/json' });
    await driver.put(INDEX, blob, { replace: old[0]?.id });
    for (const extra of old.slice(1)) await driver.remove(extra.id).catch(() => {});
  });
}

export async function saveDetails(accounts, video) {
  const holders = accounts.filter((a) => video.copies.some((c) => c.accountId === a.id));
  await Promise.all(holders.map((a) => updateIndex(a, (videos) => { videos[video.id] = entryOf(video); })));
}

async function storeIn(account, video, blob, { thumbnail, board: sheet }, { signal, onProgress }) {
  const driver = driverFor(account);
  const file = await driver.put(fileName(video.title, video.id, video.ext), blob, { mime: MIME[video.ext] ?? 'video/mp4', signal, onProgress });
  // The video is safe from here on; the rest only makes it look nicer.
  let thumb = null;
  if (thumbnail) thumb = await driver.put(`[${video.id}].jpg`, thumbnail, { mime: 'image/jpeg' }).catch(() => null);
  let board = null;
  if (sheet) board = await driver.put(`[${video.id}].frames.jpg`, sheet, { mime: 'image/jpeg' }).catch(() => null);
  await updateIndex(account, (videos) => { videos[video.id] = entryOf(video); }).catch(() => {});
  return { accountId: account.id, file, thumb, board };
}

/** Stores a picture for a video that has none, and returns its id. kind: 'board' for the sheet, 'thumb' for the thumbnail. */
export function addPicture(account, video, picture, kind) {
  return exclusive(`${kind}:${account.id}:${video.id}`, async () => {
    const driver = driverFor(account);
    const files = await driver.list();
    const name = `[${video.id}]${kind === 'board' ? '.frames' : ''}.jpg`;
    const there = files.find((f) => f.name === name); // another tab may have been first
    if (there) return there.id;
    if (!files.some((f) => identify(f)?.id === video.id)) return null; // the video was deleted meanwhile
    return driver.put(name, picture, { mime: 'image/jpeg' });
  });
}

/** Uploads a new video to the chosen account, or to the one with most room, moving on if an upload fails. */
export async function addVideo({ accounts, choice, blob, thumbnail, board, details, signal, onStage = () => {} }) {
  const now = Date.now();
  const video = { description: '', tags: [], favorite: false, pageUrl: null, duration: null, width: null, height: null, ...details, kind: kindOf(details.ext), id: randomId(), size: blob.size, createdAt: now, updatedAt: now };
  const usage = async (account) => (await driverFor(account).list()).filter((f) => !f.outside).reduce((sum, f) => sum + f.size, 0);
  let failure;
  for (const account of await rankAccounts(accounts, choice, blob.size, usage)) {
    signal?.throwIfAborted();
    const stage = `Uploading to ${account.name}`;
    onStage(stage, 0);
    try {
      return { ...video, copies: [await storeIn(account, video, blob, { thumbnail, board }, { signal, onProgress: (p) => onStage(stage, p, { loaded: p * blob.size, total: blob.size }) })] };
    } catch (err) {
      if (signal?.aborted) throw err;
      failure = new Error(`${account.name}: ${err.message}`);
    }
  }
  throw failure;
}

export async function copyVideo({ accounts, video, to, blob, thumbnail, board, signal, onStage = () => {} }) {
  const account = accounts.find((a) => a.id === to);
  const stage = `Uploading to ${account.name}`;
  return storeIn(account, video, blob, { thumbnail, board }, { signal, onProgress: (p) => onStage(stage, p, { loaded: p * blob.size, total: blob.size }) });
}

export async function removeCopy(accounts, video, copy) {
  const account = accounts.find((a) => a.id === copy.accountId);
  const driver = driverFor(account);
  await driver.remove(copy.file);
  for (const extra of [copy.thumb, copy.board]) if (extra) await driver.remove(extra).catch(() => {});
  await updateIndex(account, (videos) => { delete videos[video.id]; }).catch(() => {});
}

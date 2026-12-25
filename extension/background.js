/* globals browser */
import { classify, cleanTitle, findInPage, planCandidates, readManifest, visibleItems } from './detect.js';
import { cutFile, downloadFile, downloadStream, finished } from './download.js';
import { openStore, removeStore, stableUrl, sweepStores } from './keep.js';
import { stamp } from './shared/lib/cut.js';
import { addVideo } from './shared/lib/library.js';
import { prepare } from './shared/lib/media.js';
import { createQueue } from './shared/lib/queue.js';
import { sweepTemp } from './shared/lib/temp.js';
import { randomId } from './shared/lib/util.js';

const SELF = browser.runtime.getURL('');
const MARK = 'x-vidvault-request';
const tabs = new Map(); // tab id -> { page, items: Map<url, item> }

// site: address of the connected gallery. accounts: its storage connections, copied from there.
const settings = () => browser.storage.local.get({ site: '', accounts: [], choice: 'auto', showButton: true });
const publicAccounts = (accounts) => accounts.map(({ id, name }) => ({ id, name }));
sweepTemp(0); // only what keep.js holds survives a restart of Firefox

/* ---------- noticing videos as pages load them ---------- */

const samePage = (a, b) => a?.split('#')[0] === b?.split('#')[0];
function tabState(tabId) {
  if (!tabs.has(tabId)) tabs.set(tabId, { page: null, items: new Map() });
  return tabs.get(tabId);
}
function updateBadge(tabId) {
  const count = tabs.has(tabId) ? visibleItems([...tabs.get(tabId).items.values()]).length : 0;
  browser.browserAction.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
}
browser.browserAction.setBadgeBackgroundColor({ color: '#c8391f' });

const TYPES = ['media', 'xmlhttprequest', 'object', 'other', 'main_frame', 'sub_frame'];
const REPLAY = ['referer', 'origin', 'cookie', 'authorization'];
const sent = new Map(); // request id -> the headers a site may check before handing out a video
browser.webRequest.onSendHeaders.addListener((d) => {
  if (d.tabId < 0) return;
  sent.set(d.requestId, Object.fromEntries(d.requestHeaders.map((x) => [x.name.toLowerCase(), x.value]).filter(([name]) => REPLAY.includes(name))));
}, { urls: ['<all_urls>'], types: TYPES }, ['requestHeaders']);
for (const event of ['onCompleted', 'onErrorOccurred']) browser.webRequest[event].addListener((d) => { sent.delete(d.requestId); }, { urls: ['<all_urls>'] });

browser.webRequest.onBeforeRequest.addListener((d) => {
  tabs.set(d.tabId, { page: d.url, items: new Map() });
}, { urls: ['<all_urls>'], types: ['main_frame'] });

browser.webRequest.onResponseStarted.addListener((d) => {
  if (d.tabId < 0 || d.statusCode >= 400) return;
  const header = (name) => d.responseHeaders?.find((x) => x.name.toLowerCase() === name)?.value;
  const length = header('content-length');
  const found = classify({ url: d.url, type: d.type, contentType: header('content-type'), contentRange: header('content-range'), length: length ? Number(length) : null });
  if (!found) return;
  const { items } = tabState(d.tabId);
  if (items.has(d.url)) return;
  const headers = sent.get(d.requestId) ?? {};
  const item = { ...found, url: d.url, headers, referer: headers.referer ?? d.documentUrl ?? null, frameUrl: d.documentUrl ?? null, at: Date.now(), variants: [], drm: false };
  items.set(d.url, item);
  if (items.size > 60) items.delete(items.keys().next().value);
  updateBadge(d.tabId);
  if (item.kind === 'stream') look(item, d.tabId);
}, { urls: ['<all_urls>'], types: TYPES }, ['responseHeaders']);

async function look(item, tabId) {
  const { get, done } = asPage(item);
  try {
    const res = await get(item.url);
    if (res.ok) Object.assign(item, readManifest((await res.text()).slice(0, 2_000_000), item.url));
    updateBadge(tabId);
  } catch { /* saving will say what is wrong */ } finally { done(); }
}

// Sites that swap videos without loading a new page: forget what belonged to the previous one.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url) return;
  const state = tabState(tabId);
  if (state.page && !samePage(state.page, change.url)) state.items.clear();
  state.page = change.url;
  updateBadge(tabId);
}, { properties: ['url'] });
browser.tabs.onRemoved.addListener((tabId) => tabs.delete(tabId));

/* ---------- requests made on behalf of a page ---------- */

const pretend = new Map(); // mark -> { origin, headers, referer }

/** Returns a fetch that looks like the page's own. The page's login is only repeated to the server it was meant for. */
function asPage({ url, headers = {}, referer }) {
  const mark = randomId(20);
  pretend.set(mark, { origin: new URL(url).origin, headers, referer });
  const get = (address, options = {}) => {
    const all = new Headers(options.headers);
    all.set(MARK, mark);
    return fetch(address, { ...options, headers: all, credentials: 'include', cache: 'no-store' });
  };
  return { get, done: () => pretend.delete(mark) };
}
browser.webRequest.onBeforeSendHeaders.addListener((d) => {
  if (!d.originUrl?.startsWith(SELF)) return {};
  const mark = d.requestHeaders.find((x) => x.name.toLowerCase() === MARK)?.value;
  if (!mark) return {};
  const { origin, headers, referer } = pretend.get(mark) ?? { headers: {} };
  const replace = { origin: headers.origin, referer: headers.referer ?? referer };
  if (new URL(d.url).origin === origin) for (const name of ['cookie', 'authorization']) if (headers[name]) replace[name] = headers[name];
  const requestHeaders = d.requestHeaders.filter((x) => ![MARK, 'origin', 'referer'].includes(x.name.toLowerCase()) && !(x.name.toLowerCase() in replace));
  for (const [name, value] of Object.entries(replace)) if (value) requestHeaders.push({ name, value });
  return { requestHeaders };
}, { urls: ['<all_urls>'], types: ['xmlhttprequest'] }, ['blocking', 'requestHeaders']);

/* ---------- saving ---------- */

const notify = (title, message) => browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon.svg', title, message });
const queue = createQueue({
  onFinish(job) {
    if (job.status === 'error') { notify('Could not save the video', `${job.title}: ${job.error}`); return; }
    notify('Saved to VidVault', job.title);
    tellGallery();
  },
});

async function tellGallery() {
  const { site } = await settings();
  for (const tab of await browser.tabs.query({})) {
    if (tab.url?.startsWith(site)) browser.tabs.executeScript(tab.id, { code: 'dispatchEvent(new Event("vidvault:changed"))' }).catch(() => {});
  }
}

const MONTH = 30 * 24 * 3600 * 1000;
/*
 * Saves that are not done yet: id -> { id, title, pageUrl, choice, source, section, at, secret }
 * section: { start, end } in seconds when only a part is wanted; end is null for the end of the video
 * source: { candidates } addresses to try, { link, referer } a page to look in, or { held: true } when the store has it all
 * secret: from a private window, so it is never written down
 */
const records = new Map();
const kept = new Map(); // id -> what the store of a stopped save holds
const writeRecords = () => browser.storage.local.set({
  unfinished: [...records.values()].filter((r) => !r.secret).map(({ secret, ...r }) => ({
    // Logins stay out of storage. After a restart Firefox adds its own cookies, or the page has to be opened again.
    ...r, source: r.source.candidates ? { candidates: r.source.candidates.map(({ headers: { cookie, authorization, ...headers } = {}, ...item }) => ({ ...item, headers })) } : r.source,
  })),
});
async function forget(id) {
  records.delete(id);
  kept.delete(id);
  await writeRecords();
  await removeStore(id);
}

const restored = (async () => {
  navigator.storage.persist?.().catch(() => {});
  const { unfinished = [] } = await browser.storage.local.get('unfinished');
  for (const record of unfinished.filter((r) => Date.now() - r.at < MONTH)) {
    records.set(record.id, record);
    kept.set(record.id, await (await openStore(record.id)).kept());
    queue.add(record.title, 'save', (tools) => work(record, tools), { id: record.id, status: 'cancelled' });
  }
  await sweepStores([...records.keys()]);
  if (unfinished.length !== records.size) await writeRecords();
  if (records.size) notify(records.size === 1 ? 'One video is unfinished' : `${records.size} videos are unfinished`, 'Press the extension’s button to resume.');
})().catch((err) => console.error(err));

/** Downloads and uploads. Whatever stops it, the store keeps what was downloaded for the next try. */
async function work(record, tools) {
  const store = await openStore(record.id);
  let ready;
  let video;
  try {
    const { source, section } = record;
    const all = { ...tools, section };
    let file = await finished(store) ?? await (source.link ? fetchLink(source.link, source.referer, all, store) : fetchFirst(source.candidates ?? [], all, store));
    if (section && !file.cut) file = await cutFile(file, section, { ...tools, store });
    ready = await prepare(file.blob, { name: file.name, type: file.type, ...tools });
    const { accounts, choice } = await settings();
    video = await addVideo({
      accounts, choice: record.choice ?? choice, blob: ready.blob, thumbnail: ready.thumbnail, board: ready.board, signal: tools.signal, onStage: tools.onStage,
      details: { ...ready.details, ext: ready.ext, title: record.title, pageUrl: record.pageUrl },
    });
  } catch (err) {
    kept.set(record.id, await store.kept().catch(() => null));
    throw err;
  } finally { await ready?.cleanup(); }
  await forget(record.id);
  return video;
}

/** Finds the unfinished save of the same video, so that saving it again from a reloaded page continues that one. */
function findStopped({ pageUrl, source, section }) {
  const stopped = new Set(queue.list().filter((j) => ['error', 'cancelled'].includes(j.status)).map((j) => j.id));
  const alike = (a, b, page) => a.kind === b.kind && (a.url === b.url || (page && (stableUrl(a.url) === stableUrl(b.url) || (a.length && b.length && Math.abs(a.length - b.length) < 1))));
  return [...records.values()].find((r) => stopped.has(r.id) && JSON.stringify(r.section ?? null) === JSON.stringify(section ?? null) && (source.link ? r.source.link === source.link
    : source.candidates?.some((a) => r.source.candidates?.some((b) => alike(a, b, samePage(r.pageUrl, pageUrl))))));
}

async function start({ title, pageUrl, choice, source, section = null, blob, secret = false }) {
  if (section) title = `${title} (${label(section.start)} to ${section.end === null ? 'the end' : label(section.end)})`;
  await restored;
  if (!(await settings()).accounts.length) throw new Error('Connect the extension to your gallery first. Open your VidVault site and press this extension’s button.');
  const old = blob ? null : findStopped({ pageUrl, source, section });
  if (old) {
    Object.assign(old, { source, at: Date.now(), secret: old.secret || secret }, choice && { choice });
    await writeRecords();
    queue.retry(old.id);
    return old.id;
  }
  const record = { id: randomId(), title, pageUrl, choice, source, section, at: Date.now(), secret };
  if (blob) {
    const store = await openStore(record.id);
    await store.put('f.000000', blob);
    await store.setMeta({ done: 'file', type: blob.type, total: blob.size, name: '' });
  }
  records.set(record.id, record);
  await writeRecords();
  return queue.add(title, 'save', (tools) => work(record, tools), { id: record.id });
}

const label = (seconds) => stamp(seconds).replace(/\.0$/, '');
/** What the popup or a page sends, checked. */
function sectionOf(value) {
  if (!value) return null;
  const [start, end] = [Number(value.start) || 0, value.end == null ? null : Number(value.end)];
  if (!(start >= 0) || (end !== null && !(end > start))) throw new Error('A section must end after it starts.');
  return start === 0 && end === null ? null : { start, end };
}

async function fetchCandidate(item, tools, store) {
  const { get, done } = asPage(item);
  try { return await (item.kind === 'stream' ? downloadStream : downloadFile)(get, item.url, { ...tools, length: item.length, store }); } finally { done(); }
}

/** Tries each candidate in turn. The first one's problem is the one worth reporting. */
async function fetchFirst(candidates, tools, store) {
  const isBegun = async (item) => (await store.meta()).from === stableUrl(item.url);
  const order = [];
  for (const item of candidates) if (await isBegun(item)) order.unshift(item); else order.push(item);
  let failure;
  for (const item of order) {
    // Once part of the right video is here, trying another address would only throw that away.
    try { return await fetchCandidate(item, tools, store); } catch (err) { if (tools.signal.aborted || await isBegun(item)) throw err; failure ??= err; }
  }
  throw failure ?? new Error('Nothing is left of this video. Save it again from its page.');
}

async function fetchLink(link, referer, tools, store) {
  tools.onStage('Opening the link');
  const { get, done } = asPage({ url: link, referer });
  let candidates;
  try {
    const direct = classify({ url: link, type: 'media' });
    if (direct) candidates = [{ ...direct, url: link, referer }];
    else {
      const stop = new AbortController();
      const res = await get(link, { signal: stop.signal });
      if (!res.ok) throw new Error(`The site answered with an error (HTTP ${res.status}).`);
      const type = res.headers.get('content-type') ?? '';
      const kind = classify({ url: res.url || link, type: 'media', contentType: type })?.kind;
      if (kind) { stop.abort(); candidates = [{ kind, url: link, referer }]; } else candidates = /html/i.test(type) ? findInPage(await res.text(), res.url || link) : [];
    }
  } finally { done(); }
  if (!candidates.length) throw new Error('No video was found at that link. Open the page, press play, and save it from there.');
  return fetchFirst(candidates, tools, store);
}

/** target: { video } a player, { item } the address of a detected file, or {} for whatever the page loaded. */
async function save(tab, target, section = null) {
  const { items } = tabState(tab.id);
  const chosen = target.item && items.get(target.item);
  const candidates = chosen ? [chosen] : planCandidates({ video: target.video ?? null, items: [...items.values()] });
  if (!candidates.length) {
    if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(new URL(target.video?.frameUrl ?? tab.url).hostname)) throw new Error('YouTube videos cannot be saved with this extension.');
    throw new Error('No video file was found on this page. Press play and try again. Some sites build their videos in a way that cannot be saved.');
  }
  return start({ title: cleanTitle(tab.title) || 'Untitled video', pageUrl: tab.url, source: { candidates }, section, secret: tab.incognito });
}

const saveBlob = (tab, blob, section) => start({ title: cleanTitle(tab.title) || 'Untitled video', pageUrl: tab.url, source: { held: true }, section, blob, secret: tab.incognito });
const saveLink = (link, { referer, choice, secret } = {}) => {
  const url = new URL(link);
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only web links can be saved.');
  const name = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '').replace(/\.\w{2,5}$/, '');
  return start({ title: name || url.hostname, pageUrl: url.href, choice, source: { link: url.href, referer }, secret });
};

/* ---------- messages from the popup, pages and the gallery ---------- */

const fromGallery = async (sender) => { const { site } = await settings(); return Boolean(site && sender.frameId === 0 && sender.url?.startsWith(site)); };
const handlers = {
  async state({ tabId }) {
    await restored;
    const { site, accounts, choice } = await settings();
    const items = visibleItems([...tabState(tabId).items.values()]).map(({ headers, ...item }) => item);
    return { site, accounts: publicAccounts(accounts), choice, items, jobs: queue.list().filter((j, i) => i < 6 || j.status !== 'done').map((j) => ({ ...j, kept: kept.get(j.id) ?? null })) };
  },
  async save({ tabId, target, section }) { return save(await browser.tabs.get(tabId), target, sectionOf(section)); },
  cancel: ({ id }) => queue.cancel(id),
  retry: ({ id }) => queue.retry(id),
  async remove({ id }) { queue.remove(id); if (!queue.list().some((j) => j.id === id)) await forget(id); },
  clear: () => queue.clear(['done']),
  // From the button on a player. A blob is sent along when the page holds the whole file in memory.
  savePlayer: ({ video, blob }, sender) => (blob ? saveBlob(sender.tab, blob, sectionOf(video.section)) : save(sender.tab, { video }, sectionOf(video.section))),
  async connect({ site, accounts }, sender) {
    if (!sender.url?.startsWith(SELF)) throw new Error('Connect from the extension’s own window.');
    await browser.storage.local.set({ site, accounts });
  },
  async sync({ accounts }, sender) { if (await fromGallery(sender)) await browser.storage.local.set({ accounts }); },
  async saveLink({ link, choice }, sender) { if (await fromGallery(sender)) await saveLink(link, { choice, secret: sender.tab.incognito }); },
};
browser.runtime.onMessage.addListener((message, sender) => {
  if (!Object.hasOwn(handlers, message?.type)) return undefined;
  return Promise.resolve().then(() => handlers[message.type](message, sender)).then((value) => ({ value }), (err) => ({ error: err.message }));
});

browser.menus.create({ id: 'video', title: 'Save this video to VidVault', contexts: ['video'] });
browser.menus.create({ id: 'link', title: 'Save video from this link to VidVault', contexts: ['link'] });
browser.menus.create({ id: 'page', title: 'Save video on this page to VidVault', contexts: ['page', 'frame'] });
browser.menus.onClicked.addListener(async (info, tab) => {
  try {
    if (info.menuItemId === 'link') await saveLink(info.linkUrl, { referer: tab.url, secret: tab.incognito });
    else await save(tab, info.menuItemId === 'video' ? { video: { src: info.srcUrl, frameUrl: info.frameUrl ?? tab.url } } : {});
  } catch (err) { notify('Could not save the video', err.message); }
});

browser.runtime.onInstalled.addListener(async ({ reason }) => { if (reason === 'install' && !(await settings()).site) browser.runtime.openOptionsPage(); });

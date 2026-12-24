/* globals browser */
import { classify, cleanTitle, findInPage, planCandidates, readManifest, visibleItems } from './detect.js';
import { downloadFile, downloadStream } from './download.js';
import { addVideo } from './shared/lib/library.js';
import { prepare } from './shared/lib/media.js';
import { createQueue } from './shared/lib/queue.js';
import { sweepTemp } from './shared/lib/temp.js';
import { randomId } from './shared/lib/util.js';

const SELF = browser.runtime.getURL('');
const MARK = 'x-vidvault-request';
const tabs = new Map(); // tab id -> { page, items: Map<url, item> }

// site: address of the connected gallery. accounts: its storage connections, copied from there.
const settings = async () => ({ site: '', accounts: [], choice: 'auto', showButton: true, ...(await browser.storage.local.get()) });
const publicAccounts = (accounts) => accounts.map(({ id, name }) => ({ id, name }));
sweepTemp(0); // nothing survives a restart of Firefox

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

async function start({ title, pageUrl, choice, fetchVideo }) {
  const prefs = await settings();
  if (!prefs.accounts.length) throw new Error('Connect the extension to your gallery first. Open your VidVault site and press this extension’s button.');
  return queue.add(title, 'save', async (tools) => {
    const file = await fetchVideo(tools);
    let ready;
    try {
      ready = await prepare(file.blob, { name: file.name, type: file.type, ...tools });
      const { accounts } = await settings();
      return await addVideo({
        accounts, choice: choice ?? prefs.choice, blob: ready.blob, thumbnail: ready.thumbnail, signal: tools.signal, onStage: tools.onStage,
        details: { ...ready.details, ext: ready.ext, title, pageUrl },
      });
    } finally {
      await ready?.cleanup();
      await file.cleanup?.();
    }
  });
}

async function fetchCandidate(item, tools) {
  const { get, done } = asPage(item);
  try {
    const file = await (item.kind === 'stream' ? downloadStream : downloadFile)(get, item.url, { ...tools, length: item.length });
    return { ...file, name: new URL(item.url).pathname };
  } finally { done(); }
}

/** Tries each candidate in turn. The first one's problem is the one worth reporting. */
async function fetchFirst(candidates, tools) {
  let failure;
  for (const item of candidates) {
    try { return await fetchCandidate(item, tools); } catch (err) { if (tools.signal.aborted) throw err; failure ??= err; }
  }
  throw failure;
}

async function fetchLink(link, referer, tools) {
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
  return fetchFirst(candidates, tools);
}

/** target: { video } a player, { item } the address of a detected file, or {} for whatever the page loaded. */
async function save(tab, target) {
  const { items } = tabState(tab.id);
  const chosen = target.item && items.get(target.item);
  const candidates = chosen ? [chosen] : planCandidates({ video: target.video ?? null, items: [...items.values()] });
  if (!candidates.length) {
    if (/(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(new URL(target.video?.frameUrl ?? tab.url).hostname)) throw new Error('YouTube videos cannot be saved with this extension.');
    throw new Error('No video file was found on this page. Press play and try again. Some sites build their videos in a way that cannot be saved.');
  }
  return start({ title: cleanTitle(tab.title) || 'Untitled video', pageUrl: tab.url, fetchVideo: (tools) => fetchFirst(candidates, tools) });
}

const saveBlob = (tab, blob) => start({ title: cleanTitle(tab.title) || 'Untitled video', pageUrl: tab.url, fetchVideo: async () => ({ blob, type: blob.type, name: '' }) });
const saveLink = (link, { referer, choice } = {}) => {
  const url = new URL(link);
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only web links can be saved.');
  const name = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '').replace(/\.\w{2,5}$/, '');
  return start({ title: name || url.hostname, pageUrl: url.href, choice, fetchVideo: (tools) => fetchLink(url.href, referer, tools) });
};

/* ---------- messages from the popup, pages and the gallery ---------- */

const fromGallery = async (sender) => { const { site } = await settings(); return Boolean(site && sender.frameId === 0 && sender.url?.startsWith(site)); };
const handlers = {
  async state({ tabId }) {
    const { site, accounts, choice } = await settings();
    const items = visibleItems([...tabState(tabId).items.values()]).map(({ headers, ...item }) => item);
    return { site, accounts: publicAccounts(accounts), choice, items, jobs: queue.list().slice(0, 6) };
  },
  async save({ tabId, target }) { return save(await browser.tabs.get(tabId), target); },
  cancel: ({ id }) => queue.cancel(id),
  retry: ({ id }) => queue.retry(id),
  clear: () => queue.clear(),
  // From the button on a player. A blob is sent along when the page holds the whole file in memory.
  savePlayer: ({ video, blob }, sender) => (blob ? saveBlob(sender.tab, blob) : save(sender.tab, { video })),
  async connect({ site, accounts }, sender) {
    if (!sender.url?.startsWith(SELF)) throw new Error('Connect from the extension’s own window.');
    await browser.storage.local.set({ site, accounts });
  },
  async sync({ accounts }, sender) { if (await fromGallery(sender)) await browser.storage.local.set({ accounts }); },
  async saveLink({ link, choice }, sender) { if (await fromGallery(sender)) await saveLink(link, { choice }); },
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
    if (info.menuItemId === 'link') await saveLink(info.linkUrl, { referer: tab.url });
    else await save(tab, info.menuItemId === 'video' ? { video: { src: info.srcUrl, frameUrl: info.frameUrl ?? tab.url } } : {});
  } catch (err) { notify('Could not save the video', err.message); }
});

browser.runtime.onInstalled.addListener(async ({ reason }) => { if (reason === 'install' && !(await settings()).site) browser.runtime.openOptionsPage(); });

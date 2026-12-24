'use strict';
/* globals browser, classify, readManifest, visibleItems, planCandidates, cleanTitle */

const CHUNK = 8 * 1024 * 1024;
const SELF = browser.runtime.getURL('');
const tabs = new Map(); // tab id -> { page, items: Map<url, item> }
const jobs = new Map(); // job id -> { title, tabId, status, error, stage, progress }

/* ---------- settings and server ---------- */

const settings = async () => ({ server: '', key: '', accountId: 'auto', useLogin: false, showButton: true, ...(await browser.storage.local.get()) });

async function server(path, options = {}) {
  const { server: base, key } = await settings();
  if (!base || !key) throw new Error('Connect the extension to your VidVault first.');
  let res;
  try {
    res = await fetch(base + path, { ...options, credentials: 'omit', headers: { ...options.headers, Authorization: `Bearer ${key}` } });
  } catch { throw new Error(`Could not reach VidVault at ${base}.`); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `VidVault answered with an error (${res.status}).`);
  return data;
}
const post = (path, body) => server(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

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

const referers = new Map(); // request id -> Referer the page sent
browser.webRequest.onSendHeaders.addListener((d) => {
  if (d.tabId < 0) return;
  referers.set(d.requestId, d.requestHeaders.find((x) => x.name.toLowerCase() === 'referer')?.value);
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'object', 'other', 'main_frame', 'sub_frame'] }, ['requestHeaders']);
for (const event of ['onCompleted', 'onErrorOccurred']) browser.webRequest[event].addListener((d) => { referers.delete(d.requestId); }, { urls: ['<all_urls>'] });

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
  const item = { ...found, url: d.url, referer: referers.get(d.requestId) ?? d.documentUrl ?? null, frameUrl: d.documentUrl ?? null, at: Date.now(), variants: [], drm: false };
  items.set(d.url, item);
  if (items.size > 60) items.delete(items.keys().next().value);
  updateBadge(d.tabId);
  if (item.kind === 'stream') inspect(item, d.tabId);
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'object', 'other', 'main_frame', 'sub_frame'] }, ['responseHeaders']);

async function inspect(item, tabId) {
  try {
    const res = await fetchAsPage(item.url, item.referer);
    if (res.ok) Object.assign(item, readManifest((await res.text()).slice(0, 2_000_000), item.url));
    updateBadge(tabId);
  } catch { /* the server can still try it */ }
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

const pretend = new Map(); // url -> Referer to send
browser.webRequest.onBeforeSendHeaders.addListener((d) => {
  if (!d.originUrl?.startsWith(SELF) || !pretend.has(d.url)) return {};
  const headers = d.requestHeaders.filter((x) => !['referer', 'origin'].includes(x.name.toLowerCase()));
  headers.push({ name: 'Referer', value: pretend.get(d.url) });
  return { requestHeaders: headers };
}, { urls: ['<all_urls>'], types: ['xmlhttprequest'] }, ['blocking', 'requestHeaders']);

async function fetchAsPage(url, referer) {
  if (referer) pretend.set(url, referer);
  try { return await fetch(url, { credentials: 'include', cache: 'no-store' }); } finally { pretend.delete(url); }
}

async function siteCookies(urls, storeId) {
  const seen = new Map();
  for (const url of new Set(urls)) {
    for (const c of await browser.cookies.getAll({ url, storeId, firstPartyDomain: null, partitionKey: {} })) {
      seen.set([c.domain, c.path, c.name].join('|'), {
        name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, hostOnly: c.hostOnly, expirationDate: c.expirationDate ?? null,
      });
    }
  }
  return [...seen.values()].slice(0, 1000);
}

/* ---------- saving ---------- */

/** target: { video } a player, { item } a detected file, { link } an address, or {} for the page. */
async function save(tab, target, { useLogin } = {}) {
  const prefs = await settings();
  const items = [...tabState(tab.id).items.values()];
  let candidates;
  let pageUrl = tab.url;
  if (target.item) candidates = [{ mode: target.item.kind, url: target.item.url, ...(target.item.referer ? { referer: target.item.referer } : {}) }];
  else if (target.link) { candidates = [{ mode: 'auto', url: target.link, referer: tab.url }]; pageUrl = target.link; }
  else candidates = planCandidates({ pageUrl: tab.url, video: target.video ?? null, items });
  if (!/^https?:/.test(pageUrl) || !candidates.length) throw new Error('This page cannot be saved.');
  const job = await post('/api/import', {
    candidates, pageUrl, pageTitle: target.link ? '' : cleanTitle(tab.title), accountId: prefs.accountId, userAgent: navigator.userAgent,
    ...((useLogin ?? prefs.useLogin) ? { cookies: await siteCookies([pageUrl, ...candidates.map((c) => c.url)], tab.cookieStoreId) } : {}),
  });
  return follow(job.id, cleanTitle(tab.title) || pageUrl, tab.id);
}

async function sendPiece(id, offset, piece) {
  for (let attempt = 0; ; attempt++) {
    try { return (await server(`/api/uploads/${id}?offset=${offset}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: piece })).size; }
    catch (err) { if (attempt >= 4) throw err; await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt)); }
  }
}

/** Downloads with this browser's own connection and login, then passes the file on piece by piece. */
async function relay(tab, { stream, total }) {
  const { accountId } = await settings();
  const { id } = await post('/api/uploads', {});
  const local = `browser-${id}`;
  const title = cleanTitle(tab.title) || 'Untitled video';
  jobs.set(local, { title, tabId: tab.id, status: 'running', stage: 'Sending from this browser', progress: total ? 0 : null });
  (async () => {
    const reader = stream.getReader();
    let parts = [];
    let held = 0;
    let offset = 0;
    const flush = async () => {
      offset = await sendPiece(id, offset, new Blob(parts));
      parts = []; held = 0;
      if (total) jobs.get(local).progress = Math.min(1, offset / total);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      if ((held += value.length) >= CHUNK) await flush();
    }
    if (held) await flush();
    const job = await post(`/api/uploads/${id}/complete`, { title, pageUrl: tab.url, accountId });
    jobs.delete(local);
    follow(job.id, title, tab.id);
  })().catch((err) => { Object.assign(jobs.get(local), { status: 'error', error: err.message }); notify('Could not save the video', `${title}: ${err.message}`); });
  return local;
}

async function saveViaBrowser(tab, item) {
  const res = await fetchAsPage(item.url, item.referer);
  if (!res.ok) throw new Error(`The site refused the download (HTTP ${res.status}).`);
  return relay(tab, { stream: res.body, total: Number(res.headers.get('content-length')) || item.size });
}

const notify = (title, message) => browser.notifications.create({ type: 'basic', iconUrl: 'icons/icon.svg', title, message });

function follow(id, title, tabId) {
  jobs.set(id, { title, tabId, status: 'queued', stage: 'Waiting', progress: null });
  const check = async () => {
    try {
      const job = await server(`/api/jobs/${id}`);
      Object.assign(jobs.get(id), { title: job.title.startsWith('http') ? title : job.title, status: job.status, stage: job.stage, progress: job.progress, error: job.error, videoId: job.videoId });
      if (job.status === 'done') return notify('Saved to VidVault', job.title);
      if (job.status === 'error') return notify('Could not save the video', `${job.title}: ${job.error}`);
      if (job.status === 'cancelled') return undefined;
    } catch { /* server restarting or offline, keep trying */ }
    return setTimeout(check, 1500);
  };
  setTimeout(check, 700);
  while (jobs.size > 30) jobs.delete(jobs.keys().next().value);
  return id;
}

/* ---------- messages from the popup and pages ---------- */

const handlers = {
  async state({ tabId }) {
    const items = visibleItems([...tabState(tabId).items.values()]);
    return { items, jobs: [...jobs].map(([id, j]) => ({ id, ...j })).reverse().slice(0, 5) };
  },
  ping: () => server('/api/ping'),
  async save({ tabId, target, useLogin }) { return save(await browser.tabs.get(tabId), target, { useLogin }); },
  async relay({ tabId, item }) { return saveViaBrowser(await browser.tabs.get(tabId), item); },
  // From the button on a player. A blob is sent along when the page holds the whole file in memory.
  savePlayer: ({ video, blob }, sender) => (blob ? relay(sender.tab, { stream: blob.stream(), total: blob.size }) : save(sender.tab, { video })),
  job: ({ id }) => jobs.get(id) ?? null,
  async showButton() { const s = await settings(); return Boolean(s.showButton && s.server && s.key); },
};
browser.runtime.onMessage.addListener((message, sender) => {
  if (!Object.hasOwn(handlers, message?.type)) return undefined;
  return Promise.resolve().then(() => handlers[message.type](message, sender)).then((value) => ({ value }), (err) => ({ error: err.message }));
});

browser.menus.create({ id: 'video', title: 'Save this video to VidVault', contexts: ['video'] });
browser.menus.create({ id: 'link', title: 'Save video from this link to VidVault', contexts: ['link'] });
browser.menus.create({ id: 'page', title: 'Save video on this page to VidVault', contexts: ['page', 'frame'] });
browser.menus.onClicked.addListener(async (info, tab) => {
  const target = { video: { video: { src: info.srcUrl, frameUrl: info.frameUrl ?? tab.url } }, link: { link: info.linkUrl }, page: {} }[info.menuItemId];
  try { await save(tab, target); } catch (err) { notify('Could not save the video', err.message); }
});

browser.runtime.onInstalled.addListener(async ({ reason }) => { if (reason === 'install' && !(await settings()).key) browser.runtime.openOptionsPage(); });

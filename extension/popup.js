'use strict';
/* globals browser */
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children.filter(Boolean)); return node; };
const ask = async (message) => { const { value, error } = await browser.runtime.sendMessage(message); if (error) throw new Error(error); return value; };
const size = (n) => (n ? (n > 1e9 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`) : '');
const clock = (s) => (s ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '');
const problem = (text) => { $('problem').textContent = text; $('problem').hidden = !text; };

// Tests open the popup as a page and name the tab to act on.
const wanted = Number(new URLSearchParams(location.search).get('tab'));
let tab;
let drawn = '';

const run = (fn) => async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  problem('');
  try { await fn(); button.textContent = 'Started'; await refresh(); } catch (err) { problem(err.message); button.disabled = false; }
};
const save = (target) => run(() => ask({ type: 'save', tabId: tab.id, target, useLogin: $('login').checked }));

async function scan() {
  try {
    // The content script is missing from tabs that were open before the extension was installed.
    await browser.tabs.executeScript(tab.id, { file: 'content.js', allFrames: true, matchAboutBlank: true });
    const frames = await browser.tabs.executeScript(tab.id, { code: 'window.vidvaultScan()', allFrames: true, matchAboutBlank: true });
    return frames.flat().filter(Boolean).sort((a, b) => b.area - a.area);
  } catch { return null; } // Firefox's own pages
}

async function savePlayer(video) {
  // A video built in memory only exists inside its page, so that page has to send it.
  if (video.src.startsWith('blob:')) {
    const code = `(async () => { const v = ${JSON.stringify(video)}; if (location.href !== v.frameUrl) return null; const b = await fetch(v.src).then((r) => r.blob()).catch(() => null); return b && b.size ? window.vidvaultSave(v) : null; })()`;
    const results = await browser.tabs.executeScript(tab.id, { code, allFrames: true, matchAboutBlank: true });
    if (results.some(Boolean)) return;
  }
  await ask({ type: 'save', tabId: tab.id, target: { video }, useLogin: $('login').checked });
}

function drawVideos(videos) {
  $('videos').replaceChildren(...(videos?.length ? videos.slice(0, 6).map((v) => el('div', { className: 'item' },
    v.poster && el('img', { src: v.poster, alt: '' }),
    el('div', { className: 'grow' }, el('div', { className: 'clip', textContent: tab.title }),
      el('div', { className: 'soft', textContent: v.drm ? 'Protected with DRM, cannot be saved' : [clock(v.duration), v.height && `${v.height}p`].filter(Boolean).join(' · ') })),
    !v.drm && el('button', { className: 'main', textContent: 'Save', onclick: run(() => savePlayer(v)) })))
    : [el('p', { className: 'soft', style: 'padding:.5rem 0', textContent: videos ? 'No player found yet. If there is one, press play and open this again.' : 'Firefox does not let extensions look at this page.' })]));
}

async function refresh() {
  const { items, jobs } = await ask({ type: 'state', tabId: tab.id });
  const key = JSON.stringify(items.map((i) => [i.url, i.drm]));
  if (key !== drawn) {
    drawn = key;
    $('files-section').hidden = !items.length;
    $('files').replaceChildren(...items.slice(0, 8).map((i) => el('div', { className: 'item' },
      el('div', { className: 'grow' }, el('div', { className: 'clip', title: i.url, textContent: new URL(i.url).pathname.split('/').filter(Boolean).at(-1) ?? i.url }),
        el('div', { className: 'soft clip', textContent: [i.drm ? 'Protected with DRM' : i.kind === 'stream' ? 'Stream' : 'File', size(i.size), new URL(i.url).hostname].filter(Boolean).join(' · ') })),
      i.kind === 'direct' && el('button', { textContent: 'Send', title: 'Download with this browser and send it to VidVault. Use this if Save is refused by the site.', onclick: run(() => ask({ type: 'relay', tabId: tab.id, item: i })) }),
      !i.drm && el('button', { textContent: 'Save', onclick: save({ item: i }) }))));
  }
  $('jobs-section').hidden = !jobs.length;
  $('jobs').replaceChildren(...jobs.map((j) => {
    const bar = j.status === 'running' && el('progress', { max: 1 });
    if (bar && j.progress !== null) bar.value = j.progress;
    return el('div', { className: 'item' }, el('div', { className: 'grow' }, el('div', { className: 'clip', textContent: j.title }), bar,
      el('div', { className: j.status === 'error' ? 'err' : 'soft', textContent: { queued: 'Waiting', running: j.stage, done: 'Saved', error: j.error, cancelled: 'Cancelled' }[j.status] })));
  }));
}

(async () => {
  tab = wanted ? await browser.tabs.get(wanted) : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
  const prefs = { accountId: 'auto', useLogin: false, ...(await browser.storage.local.get()) };
  $('settings').onclick = () => { browser.runtime.openOptionsPage(); window.close(); };
  $('gallery').hidden = !prefs.server;
  $('gallery').onclick = () => { browser.tabs.create({ url: prefs.server }); window.close(); };
  let accounts;
  try { ({ accounts } = await ask({ type: 'ping' })); } catch (err) { problem(err.message); return; }
  $('account').append(new Option('Automatic (most free space)', 'auto'), ...accounts.map((a) => new Option(a.name, a.id)));
  $('account').value = accounts.some((a) => a.id === prefs.accountId) ? prefs.accountId : 'auto';
  $('account').onchange = () => browser.storage.local.set({ accountId: $('account').value });
  $('login').checked = prefs.useLogin;
  $('login').onchange = async () => {
    // Firefox asks once before any login data may leave the browser.
    if ($('login').checked) $('login').checked = await browser.permissions.request({ data_collection: ['authenticationInfo'] }).catch(() => false);
    await browser.storage.local.set({ useLogin: $('login').checked });
  };
  $('page').onclick = save({});
  $('ready').hidden = false;
  drawVideos(await scan());
  await refresh();
  setInterval(() => refresh().catch(() => {}), 1000);
})();

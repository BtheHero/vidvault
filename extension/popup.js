/* globals browser */
import { parseStamp, stamp } from './shared/lib/cut.js';
import { bytes, describeTransfer } from './shared/lib/progress.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children.filter(Boolean)); return node; };
const ask = async (message) => { const { value, error } = await browser.runtime.sendMessage(message); if (error) throw new Error(error); return value; };
const clock = (s) => (s ? stamp(Math.floor(s)).replace(/\.0$/, '') : '');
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
/** The section to save, or null for the whole video. */
function readSection(length) {
  if (!$('part-on').checked) return null;
  const start = parseStamp($('part-from').value || '0');
  const end = $('part-to').value.trim() ? parseStamp($('part-to').value) : null;
  if (start === null || (end === null && $('part-to').value.trim())) throw new Error('Write times like 5:54 or 1:02:03.');
  if (end !== null && end <= start) throw new Error('The section must end after it starts.');
  if (length && start >= length) throw new Error(`This video is only ${clock(length)} long.`);
  return { start, end };
}
const save = (target) => run(() => ask({ type: 'save', tabId: tab.id, target, section: readSection() }));

async function scan() {
  try {
    // The content script is missing from tabs that were open before the extension was installed.
    await browser.tabs.executeScript(tab.id, { file: 'content.js', allFrames: true, matchAboutBlank: true });
    const frames = await browser.tabs.executeScript(tab.id, { code: 'window.vidvaultScan()', allFrames: true, matchAboutBlank: true });
    return frames.flat().filter(Boolean).sort((a, b) => b.area - a.area);
  } catch { return null; } // Firefox's own pages
}

async function savePlayer(video) {
  const section = readSection(video.duration);
  // A video built in memory only exists inside its page, so that page has to send it.
  if (video.src.startsWith('blob:')) {
    const code = `(async () => { const v = ${JSON.stringify({ ...video, section })}; if (location.href !== v.frameUrl) return null; const b = await fetch(v.src).then((r) => r.blob()).catch(() => null); return b && b.size ? window.vidvaultSave(v) : null; })()`;
    const results = await browser.tabs.executeScript(tab.id, { code, allFrames: true, matchAboutBlank: true });
    if (results.some(Boolean)) return;
  }
  await ask({ type: 'save', tabId: tab.id, target: { video }, section });
}

function drawVideos(videos) {
  $('videos').replaceChildren(...(videos?.length ? videos.slice(0, 6).map((v) => el('div', { className: 'item' },
    v.poster && el('img', { src: v.poster, alt: '' }),
    el('div', { className: 'grow' }, el('div', { className: 'clip', textContent: tab.title }),
      el('div', { className: 'soft', textContent: v.drm ? 'Protected with DRM, cannot be saved' : [clock(v.duration), v.height && `${v.height}p`].filter(Boolean).join(' · ') })),
    !v.drm && el('button', { className: 'main', textContent: 'Save', onclick: run(() => savePlayer(v)) })))
    : [el('p', { className: 'soft', style: 'padding:.5rem 0', textContent: videos ? 'No player found yet. If there is one, press play and open this again.' : 'Firefox does not let extensions look at this page.' })]));
}

const rows = new Map(); // job id -> the parts that change while it runs
function buildJob(j) {
  const active = ['queued', 'running'].includes(j.status);
  const bar = el('progress', { max: 1, hidden: j.status !== 'running' });
  const text = el('div', { className: j.status === 'error' ? 'err' : 'soft num' });
  const more = el('div', { className: 'soft num transfer' });
  const tell = (label, type) => el('button', { textContent: label, onclick: () => ask({ type, id: j.id }).then(refresh) });
  const node = el('div', { className: 'item' }, el('div', { className: 'grow' }, el('div', { className: 'clip', textContent: j.title }), bar, text, more),
    active && tell('Pause', 'cancel'), ['error', 'cancelled'].includes(j.status) && el('div', { className: 'stack tight' }, tell(j.kept?.bytes || j.status === 'cancelled' ? 'Resume' : 'Try again', 'retry'), tell('Remove', 'remove')));
  return { status: j.status, node, bar, text, more };
}
function describeKept(kept) {
  if (!kept?.bytes) return '';
  return kept.done ? `${bytes(kept.bytes)} downloaded, not uploaded yet` : `${bytes(kept.bytes)}${kept.total ? ` of ${bytes(kept.total)}` : ''} kept`;
}
function drawJobs(jobs) {
  $('clear').hidden = !jobs.some((j) => j.status === 'done');
  let changed = jobs.length !== rows.size;
  for (const id of rows.keys()) if (!jobs.some((j) => j.id === id)) { rows.delete(id); changed = true; }
  for (const j of jobs) {
    if (rows.get(j.id)?.status !== j.status) { rows.set(j.id, buildJob(j)); changed = true; }
    const { bar, text, more } = rows.get(j.id);
    if (j.progress == null) bar.removeAttribute('value'); else bar.value = j.progress;
    text.textContent = {
      queued: 'Waiting', running: j.stage + (j.progress != null ? ` ${Math.round(j.progress * 100)}%` : ''), done: ['Saved', bytes(j.size)].filter(Boolean).join(' · '), error: j.error, cancelled: 'Paused',
    }[j.status];
    more.textContent = j.transfer ? describeTransfer(j.transfer) : ['error', 'cancelled'].includes(j.status) ? describeKept(j.kept) : '';
  }
  // Rows stay in place while only numbers change, so buttons do not vanish under the pointer.
  if (changed) $('jobs').replaceChildren(...jobs.map((j) => rows.get(j.id).node));
}

async function refresh() {
  const { items, jobs } = await ask({ type: 'state', tabId: tab.id });
  const key = JSON.stringify(items.map((i) => [i.url, i.drm]));
  if (key !== drawn) {
    drawn = key;
    $('files-section').hidden = !items.length;
    $('files').replaceChildren(...items.slice(0, 8).map((i) => el('div', { className: 'item' },
      el('div', { className: 'grow' }, el('div', { className: 'clip', title: i.url, textContent: new URL(i.url).pathname.split('/').filter(Boolean).at(-1) ?? i.url }),
        el('div', { className: 'soft clip', textContent: [i.drm ? 'Protected with DRM' : i.kind === 'stream' ? 'Stream' : 'File', bytes(i.size), new URL(i.url).hostname].filter(Boolean).join(' · ') })),
      !i.drm && el('button', { textContent: 'Save', onclick: save({ item: i.url }) }))));
  }
  $('jobs-section').hidden = !jobs.length;
  drawJobs(jobs);
}

/** The gallery's address and connections, if this tab shows one. */
async function readGallery() {
  try {
    const code = `document.querySelector('meta[name="application-name"][content="VidVault"]') && { site: location.origin + location.pathname, accounts: JSON.parse(localStorage.getItem('vidvault.accounts') || '[]') }`;
    return (await browser.tabs.executeScript(tab.id, { code }))[0] || null;
  } catch { return null; }
}

(async () => {
  tab = wanted ? await browser.tabs.get(wanted) : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
  const { site, accounts, choice } = await ask({ type: 'state', tabId: tab.id });
  $('settings').onclick = () => { browser.runtime.openOptionsPage(); window.close(); };
  $('gallery').hidden = !site;
  $('gallery').onclick = () => { browser.tabs.create({ url: site }); window.close(); };
  $('clear').onclick = () => ask({ type: 'clear' }).then(refresh);

  const gallery = await readGallery();
  if (gallery && gallery.site !== site && /^(https:|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(gallery.site)) {
    $('offer').hidden = false;
    $('offer-site').textContent = gallery.site;
    $('connect').onclick = async () => { await ask({ type: 'connect', ...gallery }); location.reload(); };
    return;
  }
  if (!site) { $('lost').hidden = false; return; }
  if (!accounts.length) problem('Your gallery has no storage yet. Open it and connect some under Storage.');
  $('account').append(new Option('Automatic (most free space)', 'auto'), ...accounts.map((a) => new Option(a.name, a.id)));
  $('account').value = accounts.some((a) => a.id === choice) ? choice : 'auto';
  $('account').onchange = () => browser.storage.local.set({ choice: $('account').value });
  $('ready').hidden = false;
  drawVideos(gallery ? [] : await scan());
  $('part-on').onchange = () => { $('part-times').hidden = !$('part-on').checked; };
  // Another section of the same video can be saved right away.
  const again = () => { problem(''); for (const b of document.querySelectorAll('#videos button, #files button')) if (b.disabled && b.textContent === 'Started') { b.disabled = false; b.textContent = 'Save'; } };
  for (const type of ['input', 'click']) $('part').addEventListener(type, again);
  for (const [button, input] of [['from-now', 'part-from'], ['to-now', 'part-to']]) {
    $(button).onclick = async () => {
      const [player] = await scan() ?? [];
      if (player) $(input).value = clock(player.time) || '0:00'; else problem('No player was found on this page.');
    };
  }
  await refresh();
  setInterval(() => refresh().catch(() => {}), 1000);
})();

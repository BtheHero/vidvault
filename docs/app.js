import { act, ago, bytes, clock, confirmDialog, dialog, field, h, toast } from './ui.js';
import { connect, copiesIn, disconnect, editAccount, exportAccounts, finishSignIn, importAccounts, library, loadLibrary, quota, redirectUri } from './store.js';
import { withControls } from './controls.js';
import { openForCutting, writeParts } from './lib/cut.js';
import { openCutter } from './cutter.js';
import { createFrames } from './frames.js';
import { showImage } from './viewer.js';
import { addVideo, copyVideo, removeCopy, saveDetails } from './lib/library.js';
import { inspect, makePictures, prepare } from './lib/media.js';
import { playable } from './lib/player.js';
import { describeTransfer } from './lib/progress.js';
import { createQueue } from './lib/queue.js';
import { TYPE_NAMES, driverFor } from './lib/storage/index.js';
import { fetchToTemp, sweepTemp } from './lib/temp.js';
import { lazyThumb, thumbUrl } from './lib/thumbs.js';

const root = document.getElementById('app');
const filters = { q: '', tag: '', account: '', kind: '', favorite: false, sort: 'newest' };
let shell = null;
let refresh = () => {}; // set by the open page, called when the library changes
let leave = () => {}; // set by a page that has something to stop

const colorOf = (id) => `var(--s${1 + Math.max(0, library.accounts.findIndex((a) => a.id === id)) % 6})`;
const nameOf = (id) => library.accounts.find((a) => a.id === id)?.name ?? 'Disconnected storage';
const typeOf = (accountId) => library.accounts.find((a) => a.id === accountId)?.type;
const siteOf = (video) => { try { return new URL(video.pageUrl).hostname.replace(/^www\./, ''); } catch { return ''; } };
/** "3 videos and 1 image" */
const countOf = (items) => {
  const images = items.filter((v) => v.kind === 'image').length;
  const say = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  return images === items.length && images ? say(images, 'image') : say(items.length - images, 'video') + (images ? ` and ${say(images, 'image')}` : '');
};
const extensionHere = () => document.documentElement.hasAttribute('data-vidvault-extension');

/* ---------- frame ---------- */

function renderShell() {
  let timer;
  const search = h('input', {
    type: 'search', className: 'search', placeholder: 'Search titles, sites and tags', 'aria-label': 'Search', value: filters.q,
    oninput: () => { clearTimeout(timer); timer = setTimeout(() => { filters.q = search.value; if (page() === '') refresh(); else location.hash = '#/'; }, 150); },
  });
  const link = (href, text, extra) => h('a', { href }, text, extra);
  const badge = h('span', { className: 'badge', hidden: true });
  const nav = h('nav', {}, link('#/', 'Gallery'), link('#/activity', 'Activity', badge), link('#/storage', 'Storage'), link('#/extension', 'Extension'));
  const main = h('main');
  root.replaceChildren(
    h('header', { className: 'top' },
      h('a', { className: 'brand', href: '#/' }, h('img', { src: 'icon.svg', alt: '' }), 'VidVault'),
      search, nav, h('button', { className: 'btn main', onclick: openAdd }, 'Add')),
    main);
  shell = { main, nav, badge };
}

const page = () => location.hash.replace(/^#\/?/, '').split('/')[0];

async function route() {
  const [name, id] = location.hash.replace(/^#\/?/, '').split('/');
  for (const a of shell.nav.children) a.toggleAttribute('aria-current', false);
  [...shell.nav.children].find((a) => a.getAttribute('href') === `#/${name}`)?.setAttribute('aria-current', 'page');
  const view = { '': galleryPage, v: videoPage, activity: activityPage, storage: storagePage, extension: extensionPage }[name] ?? galleryPage;
  leave();
  leave = () => {};
  refresh = () => {};
  shell.main.className = view === galleryPage || view === videoPage ? '' : 'narrow';
  document.title = 'VidVault';
  const holder = h('div');
  shell.main.replaceChildren(holder);
  scrollTo(0, 0);
  try { await view(holder, id); } catch (err) { holder.replaceChildren(h('p', { className: 'err' }, err.message)); }
}

/* ---------- gallery ---------- */

function card(video) {
  const img = h('img', { alt: '' });
  lazyThumb(img, library.accounts, video);
  return h('a', { className: 'card', href: `#/v/${video.id}` },
    h('div', { className: 'shot' },
      img,
      video.favorite && h('span', { className: 'fav', title: 'Favourite' }, '★'),
      video.duration && h('span', { className: 'time num' }, clock(video.duration))),
    h('div', {}, h('h3', {}, video.title),
      h('div', { className: 'meta' },
        video.copies.map((c) => h('span', { className: 'dot', color: colorOf(c.accountId), title: nameOf(c.accountId) })),
        h('span', {}, [siteOf(video), video.createdAt && ago(video.createdAt)].filter(Boolean).join(' · ')))));
}

const SORTS = {
  newest: ['Newest', (a, b) => b.createdAt - a.createdAt], oldest: ['Oldest', (a, b) => a.createdAt - b.createdAt],
  title: ['Title', (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true })],
  longest: ['Longest', (a, b) => (b.duration ?? 0) - (a.duration ?? 0)], largest: ['Largest', (a, b) => b.size - a.size],
};

function matching() {
  const words = filters.q.toLowerCase().split(/\s+/).filter(Boolean);
  return library.videos.filter((v) => {
    if (filters.kind && (v.kind === 'image') !== (filters.kind === 'image')) return false;
    if (filters.favorite && !v.favorite) return false;
    if (filters.tag && !v.tags.includes(filters.tag)) return false;
    if (filters.account && !v.copies.some((c) => c.accountId === filters.account)) return false;
    const text = `${v.title} ${v.description} ${v.tags.join(' ')} ${siteOf(v)}`.toLowerCase();
    return words.every((w) => text.includes(w));
  }).sort(SORTS[filters.sort][1]);
}

const othersOf = (a) => { const n = library.others.get(a.id); return n === 1 ? 'one more video or image' : `${n} more videos and images`; };
const showEverything = (a, everything) => { editAccount(a.id, { everything }); refresh(); return loadLibrary(); };

function galleryPage(holder) {
  const ribbon = h('div', { className: 'ribbon scroll', role: 'group', 'aria-label': 'Filter by storage' });
  const bar = h('div', { className: 'filters' });
  const grid = h('div', { className: 'grid' });
  const more = h('div', { className: 'row' });
  const trouble = h('p', { className: 'err', style: 'margin-bottom:1rem' });
  const notice = h('div');
  holder.append(ribbon, bar, trouble, notice, grid, more);
  let limit = 60;
  let drawn = '';

  const set = (change) => { Object.assign(filters, change); limit = 60; refresh(); };
  refresh = () => {
    const videos = matching();
    const holding = library.accounts.map((a) => ({ ...a, videos: copiesIn(a.id) })).filter((a) => a.videos.length);
    ribbon.hidden = !holding.length;
    ribbon.replaceChildren(...holding.map((a) => {
      const used = a.videos.reduce((sum, v) => sum + v.size, 0);
      const button = h('button', {
        color: colorOf(a.id), 'aria-pressed': String(filters.account === a.id), title: `${a.name}: ${countOf(a.videos)}`,
        onclick: () => set({ account: filters.account === a.id ? '' : a.id }),
      }, h('span', {}, a.name), h('span', { className: 'num' }, bytes(used)));
      button.style.flexGrow = used;
      return button;
    }));
    notice.replaceChildren(...library.accounts.filter((a) => library.others.get(a.id) && a.everything === undefined).map((a) => h('div', { className: 'notice row' },
      h('span', { className: 'grow' }, `${a.name} also holds ${othersOf(a)} outside the VidVault folder.`),
      h('button', { className: 'btn small main', onclick: () => showEverything(a, true) }, 'Show them'), h('button', { className: 'btn small', onclick: () => showEverything(a, false) }, 'No'))));
    const down = library.accounts.filter((a) => library.problems.has(a.id));
    trouble.hidden = !down.length;
    trouble.replaceChildren(`${down.map((a) => a.name).join(' and ')} could not be reached. `, h('a', { href: '#/storage' }, 'See why'));
    const counts = new Map();
    for (const tag of library.videos.flatMap((v) => v.tags)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    const tags = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([tag]) => tag);
    const filtered = filters.q || filters.tag || filters.account || filters.favorite || filters.kind;
    bar.hidden = !library.videos.length;
    const images = library.videos.filter((v) => v.kind === 'image').length;
    const only = (kind, text) => h('button', { className: 'chip', 'aria-pressed': String(filters.kind === kind), onclick: () => set({ kind: filters.kind === kind ? '' : kind }) }, text);
    bar.replaceChildren(
      ...(filters.kind || (images && images < library.videos.length) ? [only('video', 'Videos'), only('image', 'Images')] : []),
      h('button', { className: 'chip', 'aria-pressed': String(filters.favorite), onclick: () => set({ favorite: !filters.favorite }) }, '★ Favourites'),
      ...tags.map((t) => h('button', { className: 'chip', 'aria-pressed': String(filters.tag === t), onclick: () => set({ tag: filters.tag === t ? '' : t }) }, t)),
      h('select', { 'aria-label': 'Sort', onchange: (e) => set({ sort: e.target.value }) },
        Object.entries(SORTS).map(([value, [text]]) => h('option', { value, selected: value === filters.sort }, text))));
    const shown = videos.slice(0, limit);
    const key = JSON.stringify(shown);
    if (key !== drawn || !shown.length) {
      drawn = key;
      grid.replaceChildren(...shown.map(card));
    }
    more.replaceChildren(...(videos.length > limit ? [h('button', { className: 'btn', style: 'margin:2rem auto 0', onclick: () => { limit += 60; refresh(); } }, `Show more (${videos.length - limit} left)`)] : []));
    if (videos.length) return;
    if (!library.videos.length && !library.loaded && library.accounts.length) grid.replaceChildren(h('p', { className: 'soft' }, 'Reading your storage…'));
    else if (filtered && library.videos.length) grid.replaceChildren(h('div', { className: 'empty' }, h('h1', {}, 'Nothing matches'), h('div', {}, h('button', { className: 'btn', onclick: () => { document.querySelector('.search').value = ''; set({ q: '', tag: '', account: '', kind: '', favorite: false }); } }, 'Clear filters'))));
    else if (!library.accounts.length) grid.replaceChildren(h('div', { className: 'empty', style: 'grid-column:1/-1' }, h('h1', {}, 'Your videos and images, in your own cloud storage'),
      h('p', { className: 'soft' }, 'Connect Google Drive, Dropbox, MEGA or a storage bucket. What you save goes there, and opens here on any device you connect.'),
      h('div', { className: 'row' }, h('a', { className: 'btn main', href: '#/storage' }, 'Connect storage'), h('button', { className: 'btn', onclick: openImport }, 'I have a transfer code'))));
    else grid.replaceChildren(h('div', { className: 'empty', style: 'grid-column:1/-1' }, h('h1', {}, 'Nothing here yet'),
      h('p', { className: 'soft' }, 'Upload a file, or add the Firefox extension to save videos and images while you browse.'),
      h('div', { className: 'row' }, h('button', { className: 'btn main', onclick: openAdd }, 'Add files'), h('a', { className: 'btn', href: '#/extension' }, 'Get the extension'))));
  };
  refresh();
}

/* ---------- one video ---------- */

async function videoPage(holder, id) {
  const find = () => library.videos.find((v) => v.id === id);
  if (!find()) await loadLibrary();
  let video = find();
  if (!video) throw new Error(library.problems.size ? 'This could not be found. Some of your storage cannot be reached right now.' : 'This is no longer in your storage.');
  document.title = `${video.title} · VidVault`;
  const image = video.kind === 'image';
  const about = h('div', { className: 'about' });
  const tools = h('div');
  let cutting = false;
  let playing = null; // the copy that plays now
  const side = h('div', { className: 'side' });
  const note = h('p', { className: 'soft', role: 'status', hidden: true });
  const say = (text) => { note.textContent = text; note.hidden = !text; };
  const player = h('video', { autoplay: true, playsInline: true });
  const stop = new AbortController();
  let frames = null;
  // The images around this one, in the order of the gallery.
  let row = image ? matching().filter((v) => v.kind === 'image') : [];
  if (!row.some((v) => v.id === id)) row = library.videos.filter((v) => v.kind === 'image').sort(SORTS[filters.sort][1]); // the filters hide this one
  const place = row.findIndex((v) => v.id === id);
  const go = (step) => { if (row[place + step]) location.replace(`#/v/${row[place + step].id}`); };
  const screen = image ? showImage(video, { accounts: library.accounts, signal: stop.signal, say, go, near: { before: row[place - 1], after: row[place + 1] } })
    : withControls(player, { frames: () => frames, length: video.duration, signal: stop.signal });
  holder.append(h('div', { className: 'watch' }, h('div', {}, screen, tools, h('div', { className: 'about' }, note, about)), side));
  if (!image) thumbUrl(library.accounts, video).then((src) => { if (src) player.poster = src; });

  // Try each copy until one plays, and carry on from the same moment.
  let release = () => {};
  leave = () => { stop.abort(); player.removeAttribute('src'); player.load(); release(); frames?.close(); };
  let reason = null;
  async function play(copies, at = 0) {
    const [copy, ...rest] = copies;
    release();
    frames?.close();
    frames = null;
    if (stop.signal.aborted) return;
    if (!copy) { say(`This video could not be played${reason ? `: ${reason.message}` : ' in this browser. You can still download it.'}`); return; }
    const account = library.accounts.find((a) => a.id === copy.accountId);
    player.onerror = () => play(rest, player.currentTime || at);
    player.onplaying = () => say('');
    playing = { account, copy };
    frames = createFrames({ accounts: library.accounts, account, copy, video });
    try {
      const file = await playable(account, copy, video, { onError: (err) => { reason = err; } });
      if (file) { release = file.close; player.src = file.src; } else {
        // Private windows have no service worker to stream through, so fetch the whole video first.
        const temp = await fetchToTemp(driverFor(account), copy.file, video.size, { signal: stop.signal, onProgress: (p) => say(`Loading the video ${Math.round(p * 100)}%`) });
        const src = URL.createObjectURL(await temp.file());
        release = () => { URL.revokeObjectURL(src); temp.remove(); };
        player.src = src;
      }
      if (at) player.currentTime = at;
    } catch (err) { reason = err; await play(rest, at); }
  }
  if (!image) play(video.copies);

  const patch = async (change) => {
    const next = { ...video, ...change, updatedAt: Date.now() };
    await saveDetails(library.accounts, next);
    library.videos = library.videos.map((v) => (v.id === id ? next : v));
    video = next;
    draw();
  };

  function edit() {
    dialog('Edit details', (close) => h('form', {
      onsubmit: act(async (e) => {
        const data = new FormData(e.target);
        await patch({ title: data.get('title').trim(), description: data.get('description'), tags: [...new Set(data.get('tags').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean))] });
        close();
      }),
    },
    field('Title', { name: 'title', value: video.title, required: true, maxLength: 300 }),
    field('Tags', { name: 'tags', value: video.tags.join(', ') }, 'Separate tags with commas.'),
    h('label', { className: 'field' }, 'Description', h('textarea', { name: 'description', maxLength: 5000, value: video.description })),
    h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Save details'))));
  }

  function cut() {
    if (cutting) return;
    if (!playing || !(video.duration || Number.isFinite(player.duration))) { toast('Wait until the video has loaded.'); return; }
    cutting = true;
    tools.replaceChildren(openCutter({
      player, frames: () => frames, video, accounts: library.accounts, nameOf, signal: stop.signal,
      source: sourceOf(playing.account, playing.copy, video, stop.signal),
      save: (videos, choices) => { startCuts({ ...video, duration: video.duration || player.duration }, videos, choices); toast('Cutting. Follow it under Activity.'); },
      close: () => { cutting = false; draw(); },
    }));
    draw();
  }

  function addCopy() {
    const free = library.accounts.filter((a) => !video.copies.some((c) => c.accountId === a.id));
    dialog('Copy to other storage', (close) => (free.length ? h('form', {
      onsubmit: act(async (e) => {
        const data = new FormData(e.target);
        startCopy(video, data.get('to'), data.get('from'));
        close(); toast('Copying. Follow it under Activity.');
      }),
    },
    field('Copy to', { name: 'to', options: free.map((a) => h('option', { value: a.id }, a.name)) }),
    field('Afterwards', { name: 'from', options: [h('option', { value: '' }, 'Keep every copy'), ...video.copies.map((c) => h('option', { value: c.accountId }, `Remove it from ${nameOf(c.accountId)}`))] }),
    h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Start copying')))
      : h('div', { className: 'stack' }, h('p', {}, `Every connected storage already has this ${image ? 'image' : 'video'}.`), h('div', { className: 'row end' }, h('a', { className: 'btn main', href: '#/storage', onclick: close }, 'Connect more storage')))));
  }

  function draw() {
    about.replaceChildren(
      h('h1', {}, video.title),
      h('div', { className: 'row' },
        h('button', { className: 'btn', 'aria-pressed': String(video.favorite), onclick: act(() => patch({ favorite: !video.favorite })) }, video.favorite ? '★ Favourite' : '☆ Favourite'),
        h('button', { className: 'btn', onclick: edit }, 'Edit details'),
        !image && h('button', { className: 'btn', 'aria-pressed': String(cutting), onclick: cut }, 'Cut'),
        h('button', { className: 'btn', onclick: act(() => download(video)) }, 'Download'),
        h('button', {
          className: 'btn bad', onclick: () => confirmDialog(`Delete this ${image ? 'image' : 'video'}?`, `The file is also deleted from ${video.copies.map((c) => nameOf(c.accountId)).join(' and ')}. ${video.copies.some((c) => c.found && typeOf(c.accountId) === 'mega') ? 'In MEGA it goes to the rubbish bin.' : 'This cannot be undone.'}`, image ? 'Delete image' : 'Delete video',
            async () => {
              leave();
              for (const copy of video.copies) await removeCopy(library.accounts, video, copy);
              library.videos = library.videos.filter((v) => v.id !== id);
              location.hash = '#/'; toast(image ? 'Image deleted.' : 'Video deleted.');
              loadLibrary();
            }),
        }, 'Delete')),
      video.tags.length ? h('div', { className: 'row' }, video.tags.map((t) => h('button', { className: 'chip', onclick: () => { filters.tag = t; location.hash = '#/'; } }, t))) : '',
      video.description ? h('p', { className: 'text' }, video.description) : '');
    side.replaceChildren(
      h('section', {}, h('h2', {}, 'Stored in'),
        h('div', {}, video.copies.map((c) => h('div', { className: 'line' },
          h('span', { className: 'dot', color: colorOf(c.accountId) }), h('span', { className: 'grow' }, nameOf(c.accountId)),
          video.copies.length > 1 && h('button', {
            className: 'btn small bad', onclick: () => confirmDialog('Remove this copy?', `The file is deleted from ${nameOf(c.accountId)}. The other copies stay.`, 'Remove copy',
              async () => { await removeCopy(library.accounts, video, c); await loadLibrary(); }),
          }, 'Remove')))),
        h('div', {}, h('button', { className: 'btn', onclick: addCopy }, 'Copy or move'))),
      h('section', {}, h('h2', {}, 'Details'), h('div', {},
        [['Length', clock(video.duration)], [image ? 'Dimensions' : 'Picture', video.width && `${video.width} × ${video.height}`], ['Size', bytes(video.size)], ['Saved', video.createdAt && new Date(video.createdAt).toLocaleString()]]
          .filter(([, v]) => v).map(([k, v]) => h('div', { className: 'line' }, h('span', { className: 'soft grow' }, k), h('span', { className: 'num' }, v))),
        video.pageUrl && /^https?:/.test(video.pageUrl) && h('div', { className: 'line' }, h('span', { className: 'soft grow' }, 'Source'), h('a', { href: video.pageUrl, target: '_blank', rel: 'noopener noreferrer' }, siteOf(video))))));
  }
  // Only redraw for real changes, so buttons do not vanish under the pointer.
  refresh = () => { const next = find() ?? video; if (JSON.stringify(next) !== JSON.stringify(video)) { video = next; draw(); } };
  draw();
}

/* ---------- adding, copying, downloading ---------- */

const queue = createQueue({
  onChange: () => {
    const active = queue.active();
    shell.badge.hidden = !active;
    shell.badge.textContent = active;
    drawJobs();
  },
  onFinish: (job) => {
    if (job.status === 'error') toast(`${job.title}: ${job.error}`);
    else loadLibrary();
  },
});
addEventListener('beforeunload', (e) => { if (queue.active()) e.preventDefault(); });

const startUpload = (file, choice) => queue.add(file.name.replace(/\.[^.]+$/, ''), 'save', async ({ signal, onStage }) => {
  onStage('Reading the file');
  const { blob, ext, details, thumbnail, board, cleanup } = await prepare(file, { name: file.name, signal, onStage });
  try {
    return await addVideo({ accounts: library.accounts, choice, blob, thumbnail, board, signal, onStage, details: { ...details, ext, title: file.name.replace(/\.[^.]+$/, '') } });
  } finally { await cleanup(); }
});

/** Downloads a stored video to a temporary file, from whichever copy answers. */
async function fetchVideo(video, { signal, onStage }) {
  let failure;
  for (const copy of video.copies) {
    const account = library.accounts.find((a) => a.id === copy.accountId);
    const stage = `Downloading from ${account.name}`;
    onStage(stage, 0);
    try { return await fetchToTemp(driverFor(account), copy.file, video.size, { signal, onProgress: (p) => onStage(stage, p, { loaded: p * video.size, total: video.size }) }); } catch (err) { if (signal.aborted) throw err; failure = err; }
  }
  throw failure;
}

const startCopy = (video, to, from) => queue.add(video.title, 'copy', async ({ signal, onStage }) => {
  const temp = await fetchVideo(video, { signal, onStage });
  try {
    const blob = await temp.file();
    await copyVideo({ accounts: library.accounts, video, to, blob, ...(await makePictures(blob, video.duration, { signal, onStage })), signal, onStage });
  } finally { await temp.remove(); }
  const old = video.copies.find((c) => c.accountId === from);
  if (old) await removeCopy(library.accounts, video, old);
  return video;
});

const sourceOf = (account, copy, video, signal) => ({ size: video.size, read: (start, end) => driverFor(account).read(copy.file, { start, end: end - 1, signal }) });

/** Makes one or more new videos ({ title, parts }) from parts of a stored one. The original only goes once all of them are stored. */
function startCuts(video, videos, { choice, replace }) {
  let left = videos.length;
  const onSaved = async () => {
    if (--left || !replace) return;
    try { for (const copy of video.copies) await removeCopy(library.accounts, video, copy); } catch (err) { toast(`Everything is saved, but the original could not be deleted: ${err.message}`); }
  };
  for (const { title, parts } of videos) startCut(video, parts, { title, choice, onSaved });
}
const startCut = (video, parts, { title, choice, onSaved }) => queue.add(title, 'cut', async ({ signal, onStage }) => {
  const total = parts.reduce((sum, p) => sum + p.end - p.start, 0);
  const size = video.size * (total / video.duration);
  let made;
  let failure;
  for (const copy of video.copies) {
    const account = library.accounts.find((a) => a.id === copy.accountId);
    if (!account) continue;
    let file;
    onStage('Cutting the video', 0);
    try {
      file = await openForCutting(sourceOf(account, copy, video, signal), { signal, ahead: true });
      made = await writeParts(file, parts, { signal, onProgress: (p) => onStage('Cutting the video', p, { loaded: p * size, total: size, estimated: true }) });
      break;
    } catch (err) { if (signal.aborted) throw err; failure = err; } finally { file?.close(); }
  }
  if (!made) throw failure ?? new Error('The storage with this video is not connected.');
  try {
    const blob = await made.temp.file();
    const known = await inspect(blob);
    if (!known || Math.abs(known.duration - made.duration) > 2) throw new Error('The cut video did not come out right, so it was not saved. The original is unchanged.');
    const { format, ...details } = known;
    const pictures = await makePictures(blob, known.duration, { signal, onStage });
    const { description, tags, favorite, pageUrl } = video;
    const saved = await addVideo({ accounts: library.accounts, choice, blob, ...pictures, signal, onStage, details: { description, tags, favorite, pageUrl, ...details, title, ext: made.ext } });
    await onSaved();
    return saved;
  } finally { await made.temp.remove(); }
});

function saveAs(href, name = '') {
  const link = h('a', { href, download: name });
  document.body.append(link);
  link.click();
  link.remove();
}
async function download(video) {
  const name = `${video.title.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 150)}.${video.ext}`;
  for (const copy of video.copies) {
    const driver = driverFor(library.accounts.find((a) => a.id === copy.accountId));
    if (driver.url) { saveAs(await driver.url(copy.file, { filename: name })); return; }
  }
  queue.add(video.title, 'download', async (tools) => {
    const temp = await fetchVideo(video, tools);
    const href = URL.createObjectURL(await temp.file());
    saveAs(href, name);
    setTimeout(() => { URL.revokeObjectURL(href); temp.remove(); }, 10 * 60_000); // the browser may still be copying it
    return video;
  });
  toast('Downloading. Follow it under Activity.');
}

function openAdd() {
  if (!library.accounts.length) { location.hash = '#/storage'; toast('Connect storage first, so there is somewhere to put it.'); return; }
  dialog('Add videos or images', (close) => {
    let files = [];
    const list = h('span', {}, 'Drop videos or images here, or choose them');
    const pick = (chosen) => { files = [...chosen]; list.textContent = files.length ? files.map((f) => f.name).join(', ') : 'Drop videos or images here, or choose them'; };
    const input = h('input', { type: 'file', accept: 'video/*,image/*,.mkv,.heic', multiple: true, hidden: true, onchange: () => pick(input.files) });
    const drop = h('label', {
      className: 'drop', tabIndex: 0,
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } },
      ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
      ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); pick(e.dataTransfer.files); },
    }, input, list);
    const target = field('Store in', { name: 'account', options: [h('option', { value: 'auto' }, 'Automatic (most free space)'), ...library.accounts.map((a) => h('option', { value: a.id }, a.name))] });
    // Sites do not let other websites read their files, so links are handled by the extension.
    const url = extensionHere() ? field('Link to a video or image, or a page with a video', { type: 'url', name: 'url', placeholder: 'https://' }, 'Downloaded by the extension. Follow it in the extension’s window.')
      : h('p', { className: 'hint' }, 'To save from a link, ', h('a', { href: '#/extension', onclick: close }, 'connect the Firefox extension'), '.');
    return h('form', {
      onsubmit: act(async (e) => {
        const data = new FormData(e.target);
        if (!data.get('url') && !files.length) throw new Error('Choose a file first.');
        if (data.get('url')) dispatchEvent(new CustomEvent('vidvault:save-link', { detail: JSON.stringify({ link: data.get('url'), choice: data.get('account') }) }));
        for (const file of files) startUpload(file, data.get('account'));
        close();
        if (files.length) location.hash = '#/activity'; else toast('Sent to the extension.');
      }),
    }, drop, url, target, h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Save')));
  });
}

/* ---------- activity ---------- */

let drawJobs = () => {};

function activityPage(holder) {
  const list = h('div');
  const clear = h('button', { className: 'btn', onclick: () => queue.clear() }, 'Clear finished');
  holder.append(h('div', { className: 'stack' }, h('div', { className: 'row' }, h('h1', { className: 'grow' }, 'Activity'), clear),
    h('p', { className: 'soft' }, 'Uploads, copies, cuts and downloads made on this page. Keep the tab open until they finish. What the extension saves is listed in its own window.'), list));
  const DONE = { save: 'Saved', copy: 'Copied', download: 'Downloaded', cut: 'Cut and saved' };
  const rows = new Map(); // job id -> the parts that change while it runs
  const build = (j) => {
    const active = ['queued', 'running'].includes(j.status);
    const bar = h('progress', { max: 1, hidden: j.status !== 'running' });
    const text = h('span', { className: j.status === 'error' ? 'err' : 'hint num' });
    const el = h('div', { className: 'job' },
      h('div', { className: 'row' },
        h('div', { className: 'title grow' }, j.status === 'done' && j.videoId ? h('a', { href: `#/v/${j.videoId}` }, j.title) : j.title),
        active && h('button', { className: 'btn small', onclick: () => queue.cancel(j.id) }, 'Cancel'),
        ['error', 'cancelled'].includes(j.status) && h('button', { className: 'btn small', onclick: () => queue.retry(j.id) }, 'Try again')),
      bar, text);
    return { status: j.status, el, bar, text };
  };
  drawJobs = () => {
    if (!list.isConnected) return;
    const jobs = queue.list();
    clear.hidden = !jobs.some((j) => !['queued', 'running'].includes(j.status));
    let changed = jobs.length !== rows.size || !jobs.length;
    for (const id of rows.keys()) if (!jobs.some((j) => j.id === id)) { rows.delete(id); changed = true; }
    for (const j of jobs) {
      if (rows.get(j.id)?.status !== j.status) { rows.set(j.id, build(j)); changed = true; }
      const { bar, text } = rows.get(j.id);
      if (j.progress == null) bar.removeAttribute('value'); else bar.value = j.progress;
      text.textContent = {
        queued: 'Waiting', running: [j.stage + (j.progress != null ? ` ${Math.round(j.progress * 100)}%` : ''), describeTransfer(j.transfer ?? {})].filter(Boolean).join(' · '),
        done: [`${DONE[j.kind]} ${ago(j.updatedAt)}`, bytes(j.size)].filter(Boolean).join(' · '), cancelled: 'Cancelled', error: j.error,
      }[j.status];
    }
    // Rows stay in place while only numbers change, so buttons do not vanish under the pointer.
    if (changed) list.replaceChildren(...(jobs.length ? jobs.map((j) => rows.get(j.id).el) : [h('p', { className: 'soft' }, 'Nothing yet.')]));
  };
  const timer = setInterval(() => { if (queue.active()) drawJobs(); }, 1000); // keeps the speed honest when nothing arrives
  leave = () => clearInterval(timer);
  drawJobs();
}

/* ---------- storage ---------- */

const GB = 1024 ** 3;
const limitField = (value) => field('Space limit in GB (optional)', { type: 'number', name: 'limit', min: 1, step: 'any', value: value ? value / GB : '' }, 'VidVault will not store more than this here.');
const readLimit = (data) => (data.get('limit') ? Math.round(Number(data.get('limit')) * GB) : null);

// One registration works for several accounts of the same service.
const knownClient = (type) => library.accounts.find((a) => a.type === type)?.config ?? {};

const CONNECT = {
  gdrive: () => ({
    intro: h('div', { className: 'stack' },
      h('p', {}, 'Google needs you to register your site once. It is free:'),
      h('ol', { className: 'steps' },
        h('li', {}, 'Open ', h('a', { href: 'https://console.cloud.google.com/apis/library/drive.googleapis.com', target: '_blank', rel: 'noopener' }, 'Google Cloud Console'), ', create a project and enable the Google Drive API.'),
        h('li', {}, 'Set up the OAuth consent screen as External, then publish the app. While it is in testing, Google signs you out every 7 days.'),
        h('li', {}, 'Under Credentials, create an OAuth client ID of type Web application with this redirect address:', h('span', { className: 'code' }, redirectUri()))),
      h('p', { className: 'hint' }, 'VidVault can only see files it creates, not the rest of your Drive.')),
    fields: [field('Client ID', { name: 'clientId', required: true, value: knownClient('gdrive').clientId ?? '' }),
      field('Client secret', { name: 'clientSecret', type: 'password', required: true, autocomplete: 'off', value: knownClient('gdrive').clientSecret ?? '' })],
    button: 'Continue to Google',
  }),
  dropbox: () => ({
    intro: h('div', { className: 'stack' },
      h('p', {}, 'Dropbox needs you to register your site once. It is free:'),
      h('ol', { className: 'steps' },
        h('li', {}, 'Open the ', h('a', { href: 'https://www.dropbox.com/developers/apps/create', target: '_blank', rel: 'noopener' }, 'Dropbox App Console'), ' and choose Scoped access, then App folder. Give the app any name that is still free.'),
        h('li', {}, 'On the Permissions tab, tick ', h('b', {}, 'account_info.read, files.metadata.read, files.content.read'), ' and ', h('b', {}, 'files.content.write'), '. Press Submit.'),
        h('li', {}, 'On the Settings tab, add this address under Redirect URIs:', h('span', { className: 'code' }, redirectUri())),
        h('li', {}, 'Copy the App key from the Settings tab. The secret is not needed.')),
      h('p', { className: 'hint' }, 'VidVault gets a folder of its own under Apps, and cannot see the rest of your Dropbox.')),
    fields: [field('App key', { name: 'clientId', required: true, autocomplete: 'off', value: knownClient('dropbox').clientId ?? '' })],
    button: 'Continue to Dropbox',
  }),
  mega: () => ({
    intro: h('p', { className: 'hint' }, 'Your password is used once to sign in and is not stored. Files go in a VidVault folder.'),
    fields: [field('Email', { name: 'email', type: 'email', required: true, autocomplete: 'off' }), field('Password', { name: 'password', type: 'password', required: true, autocomplete: 'off' }),
      field('Two-factor code', { name: 'code', inputMode: 'numeric', autocomplete: 'one-time-code' }, 'Only if your account uses one.')],
    button: 'Connect MEGA',
  }),
  s3: () => ({
    intro: h('div', { className: 'stack' }, h('p', {}, 'Works with Cloudflare R2, Backblaze B2, Wasabi, AWS S3 and others. Create a private bucket, a key limited to it, and add this CORS rule in the bucket’s settings so your site may use it:'),
      h('span', { className: 'code' }, JSON.stringify([{ AllowedOrigins: [location.origin], AllowedMethods: ['GET', 'PUT', 'POST', 'DELETE'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }]))),
    fields: [field('Endpoint', { name: 'endpoint', type: 'url', placeholder: 'https://…' }, 'Leave empty for AWS.'), field('Region', { name: 'region', placeholder: 'auto' }),
      field('Bucket', { name: 'bucket', required: true }), field('Access key ID', { name: 'accessKeyId', required: true, autocomplete: 'off' }),
      field('Secret access key', { name: 'secretAccessKey', type: 'password', required: true, autocomplete: 'off' }), field('Folder inside the bucket (optional)', { name: 'prefix' })],
    button: 'Connect bucket',
  }),
};

function openConnect(type, existing) {
  const { intro, fields, button } = CONNECT[type]();
  dialog(existing ? `Reconnect ${existing.name}` : `Connect ${TYPE_NAMES[type]}`, (close) => h('form', {
    onsubmit: act(async (e) => {
      const data = new FormData(e.target);
      const { limit, ...values } = Object.fromEntries([...data].filter(([, v]) => v !== ''));
      const url = await connect(type, { ...values, ...(existing ? { reconnect: existing.id } : { limitBytes: readLimit(data) }) });
      if (url) { location.href = url; return; }
      close(); toast('Storage connected.');
    }),
  }, intro, !existing && field('Name', { name: 'name', value: TYPE_NAMES[type] === 'S3-compatible' ? 'My bucket' : TYPE_NAMES[type], required: true, maxLength: 60 }), fields, !existing && limitField(),
  h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, button))));
}

function openExport() {
  dialog('Use on another device', (close) => {
    const result = h('div', { className: 'stack' });
    return h('form', {
      onsubmit: act(async (e) => {
        const code = await exportAccounts(new FormData(e.target).get('passphrase'));
        result.replaceChildren(h('p', {}, 'On the other device, open this site and choose “I have a transfer code”. Paste the code and type the same passphrase.'),
          h('span', { className: 'code', id: 'transfer-code' }, code),
          h('div', {}, h('button', { type: 'button', className: 'btn', onclick: act(async () => { await navigator.clipboard.writeText(code); toast('Copied.'); }) }, 'Copy code')));
      }),
    }, h('p', { className: 'hint' }, 'The code holds the keys to your connected storage, locked with a passphrase you choose. Send the code to yourself, but never together with the passphrase.'),
    field('Passphrase', { type: 'password', name: 'passphrase', required: true, minLength: 10, autocomplete: 'new-password' }, 'At least 10 characters.'), result,
    h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Close'), h('button', { className: 'btn main' }, 'Create code')));
  });
}

function openImport() {
  dialog('Connect with a transfer code', (close) => h('form', {
    onsubmit: act(async (e) => {
      const data = new FormData(e.target);
      await importAccounts(data.get('code'), data.get('passphrase'));
      close(); toast('Storage connected.');
    }),
  }, h('label', { className: 'field' }, 'Code', h('textarea', { name: 'code', required: true, spellcheck: false })),
  field('Passphrase', { type: 'password', name: 'passphrase', required: true, autocomplete: 'off' }),
  h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Connect'))));
}

function storagePage(holder) {
  const list = h('div');
  const service = (type, text) => h('button', { onclick: () => openConnect(type) }, h('b', {}, TYPE_NAMES[type]), h('span', {}, text));
  const share = h('button', { className: 'btn', onclick: openExport }, 'Use on another device');
  holder.append(h('div', { className: 'stack', style: 'gap:1.75rem' },
    h('h1', {}, 'Storage'), list,
    h('section', { className: 'stack' }, h('h2', {}, 'Connect storage'), h('div', { className: 'services' },
      service('gdrive', '15 GB free, shared with Gmail and Photos'), service('dropbox', '2 GB free'), service('mega', '20 GB free, encrypted'), service('s3', 'R2, B2, Wasabi, AWS')),
    h('p', { className: 'hint' }, 'You can connect several accounts of the same service. New files go to the account with the most free space unless you choose one.')),
    h('section', { className: 'stack' }, h('h2', {}, 'Other devices'),
      h('p', { className: 'soft' }, 'Your connections are kept in this browser only. Anyone who can use this browser profile can open your gallery. Move them to your phone or another computer with a transfer code.'),
      h('div', { className: 'row' }, share, h('button', { className: 'btn', onclick: openImport }, 'I have a transfer code')))));

  const room = new Map(); // account id -> { total, free }, asked once per visit
  const ask = (a) => { if (!room.has(a.id)) { room.set(a.id, null); quota(a).then((q) => { room.set(a.id, q); refresh(); }, () => {}); } };
  refresh = () => {
    if (!list.isConnected) return;
    share.hidden = !library.accounts.length;
    list.replaceChildren(...library.accounts.map((a) => {
      ask(a);
      const videos = copiesIn(a.id);
      const only = videos.filter((v) => v.copies.length === 1);
      const space = room.get(a.id);
      const problem = library.problems.get(a.id);
      const rename = () => dialog(`Edit ${a.name}`, (close) => h('form', {
        onsubmit: act(async (e) => { const d = new FormData(e.target); editAccount(a.id, { name: d.get('name'), limitBytes: readLimit(d) }); close(); refresh(); }),
      }, field('Name', { name: 'name', value: a.name, required: true, maxLength: 60 }), limitField(a.limitBytes),
      h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Save changes'))));
      const remove = () => confirmDialog(`Disconnect ${a.name}?`, `Its files stay in the account and come back if you connect it again.${only.length ? ` Until then, what is stored only there (${countOf(only)}) will not be in the gallery.` : ''}`, 'Disconnect',
        () => disconnect(a.id));
      return h('div', { className: 'account' },
        h('div', { className: 'row' }, h('span', { className: 'dot', color: colorOf(a.id) }), h('b', {}, a.name), h('span', { className: 'soft grow' }, a.name === TYPE_NAMES[a.type] ? '' : TYPE_NAMES[a.type]),
          h('button', { className: 'btn small', onclick: () => openConnect(a.type, a) }, 'Reconnect'),
          h('button', { className: 'btn small', onclick: rename }, 'Edit'), h('button', { className: 'btn small bad', onclick: remove }, 'Disconnect')),
        space?.total && h('progress', { max: 1, value: 1 - space.free / space.total, color: colorOf(a.id) }),
        h('span', { className: problem ? 'err' : 'hint num' }, problem ?? [`${countOf(videos)}, ${bytes(videos.reduce((sum, v) => sum + v.size, 0))}`,
          space?.total && `${bytes(space.free)} free of ${bytes(space.total)}`, a.limitBytes && `limit ${bytes(a.limitBytes)}`].filter(Boolean).join(' · ')),
        !problem && library.others.get(a.id) > 0 && h('div', { className: 'row' }, h('span', { className: 'hint grow' }, `${othersOf(a)} outside the VidVault folder`.replace(/^o/, 'O')), h('button', { className: 'btn small', onclick: () => showEverything(a, true) }, 'Show them')),
        a.everything && h('div', { className: 'row' }, h('span', { className: 'hint grow' }, 'Shows videos and images from the whole account.'), h('button', { className: 'btn small', onclick: () => showEverything(a, false) }, 'Only the VidVault folder')));
    }));
  };
  refresh();
}

/* ---------- extension ---------- */

function extensionPage(holder) {
  const status = h('p');
  holder.append(h('div', { className: 'stack', style: 'gap:1.25rem' },
    h('h1', {}, 'Firefox extension'), status,
    h('ol', { className: 'steps' },
      h('li', {}, 'Install “Save to VidVault” in Firefox on your computer. The project’s README has the steps.'),
      h('li', {}, 'Connect your storage here first, then come back to this page.'),
      h('li', {}, 'Press the extension’s button in the toolbar and choose ', h('b', {}, 'Connect to this gallery'), '.')),
    h('p', { className: 'soft' }, 'After that, point at a video on any site and press Save to VidVault. To save an image, or one frame of a video, right-click it. Firefox downloads it and uploads it to your storage, so keep Firefox open until it finishes. Changes you make under Storage reach the extension when this site is open.')));
  refresh = () => {
    status.className = extensionHere() ? '' : 'soft';
    status.textContent = extensionHere() ? 'The extension is connected to this gallery.' : 'The extension is not connected in this browser yet.';
  };
  refresh();
}

/* ---------- start ---------- */

const message = await finishSignIn();
renderShell();
addEventListener('hashchange', route);
addEventListener('vidvault:library', () => refresh());
addEventListener('vidvault:extension', () => refresh()); // the extension introduced itself
const restored = () => document.documentElement.removeAttribute('data-vidvault-restored') ?? toast('Your browser had cleared this site’s data. The extension connected your storage again.');
addEventListener('vidvault:restored', restored);
addEventListener('vidvault:changed', () => loadLibrary()); // the extension saved something
// Coming back to the tab shows what other devices added meanwhile.
let checked = Date.now();
addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - checked > 60_000) { checked = Date.now(); loadLibrary(); } });
await route();
if (message) toast(message);
if (document.documentElement.hasAttribute('data-vidvault-restored')) restored(); // that was before this page listened
if (library.accounts.length) loadLibrary(); else library.loaded = true;
sweepTemp();

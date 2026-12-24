import { act, ago, api, bytes, clock, confirmDialog, dialog, field, h, toast } from './ui.js';

const root = document.getElementById('app');
const TYPE_NAMES = { local: 'Server disk', gdrive: 'Google Drive', mega: 'MEGA', s3: 'S3-compatible' };
const state = { accounts: [], jobs: [], filters: { q: '', tag: '', account: '', favorite: false, sort: 'newest' } };
let shell = null;
let refresh = () => {}; // set by the open page, called when a save finishes

const colorOf = (id) => {
  const account = state.accounts.findIndex((a) => a.id === id);
  return account < 0 || state.accounts[account].type === 'local' ? 'var(--s0)' : `var(--s${1 + (state.accounts.slice(0, account).filter((a) => a.type !== 'local').length % 6)})`;
};
const loadAccounts = async (fresh) => { state.accounts = await api('GET', `/api/accounts${fresh ? '?fresh=1' : ''}`); };
const accountOptions = () => [
  h('option', { value: 'auto' }, 'Automatic (most free space)'),
  ...state.accounts.map((a) => h('option', { value: a.id }, a.name)),
];

/* ---------- frame ---------- */

function renderLogin() {
  shell = null;
  const problem = h('p', { className: 'err', role: 'alert' });
  root.replaceChildren(h('div', { className: 'login' }, h('form', {
    onsubmit: act(async (e) => {
      problem.textContent = '';
      try { await api('POST', '/api/login', { password: new FormData(e.target).get('password') }); } catch (err) { problem.textContent = err.message; return; }
      await enter();
    }),
  },
  h('div', { className: 'brand' }, h('img', { src: '/icon.svg', alt: '' }), 'VidVault'),
  field('Password', { type: 'password', name: 'password', required: true, autocomplete: 'current-password', autofocus: true }),
  problem, h('button', { className: 'btn main' }, 'Sign in'))));
}

function renderShell() {
  let timer;
  const search = h('input', {
    type: 'search', className: 'search', placeholder: 'Search titles, sites and tags', 'aria-label': 'Search', value: state.filters.q,
    oninput: () => { clearTimeout(timer); timer = setTimeout(() => { state.filters.q = search.value; if (page() === '') refresh(); else location.hash = '#/'; }, 250); },
  });
  const link = (href, text, extra) => h('a', { href }, text, extra);
  const badge = h('span', { className: 'badge', hidden: true });
  const nav = h('nav', {}, link('#/', 'Gallery'), link('#/activity', 'Activity', badge), link('#/storage', 'Storage'), link('#/extension', 'Extension'));
  const main = h('main');
  root.replaceChildren(
    h('header', { className: 'top' },
      h('a', { className: 'brand', href: '#/' }, h('img', { src: '/icon.svg', alt: '' }), 'VidVault'),
      search, nav, h('button', { className: 'btn main', onclick: openAdd }, 'Add video')),
    main);
  shell = { main, nav, badge };
}

const page = () => location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];

async function route() {
  if (!shell) return;
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const [name, id] = path.split('/');
  for (const a of shell.nav.children) a.toggleAttribute('aria-current', false);
  [...shell.nav.children].find((a) => a.getAttribute('href') === `#/${name}`)?.setAttribute('aria-current', 'page');
  const view = { '': galleryPage, v: videoPage, activity: activityPage, storage: storagePage, extension: extensionPage }[name] ?? galleryPage;
  refresh = () => {};
  shell.main.className = view === galleryPage || view === videoPage ? '' : 'narrow';
  document.title = 'VidVault';
  const holder = h('div');
  shell.main.replaceChildren(holder);
  scrollTo(0, 0);
  try { await view(holder, id, new URLSearchParams(query)); } catch (err) { holder.replaceChildren(h('p', { className: 'err' }, err.message)); }
}

/* ---------- gallery ---------- */

function card(video) {
  return h('a', { className: 'card', href: `#/v/${video.id}` },
    h('div', { className: 'shot' },
      h('img', { src: `/api/videos/${video.id}/thumb`, alt: '', loading: 'lazy', onerror: (e) => e.target.remove() }),
      video.favorite && h('span', { className: 'fav', title: 'Favourite' }, '★'),
      video.duration && h('span', { className: 'time num' }, clock(video.duration))),
    h('div', {}, h('h3', {}, video.title),
      h('div', { className: 'meta' },
        video.copies.map((c) => h('span', { className: 'dot', color: colorOf(c.accountId), title: c.name })),
        h('span', {}, [video.site, ago(video.createdAt)].filter(Boolean).join(' · ')))));
}

async function galleryPage(holder) {
  const { filters } = state;
  const ribbon = h('div', { className: 'ribbon scroll', role: 'group', 'aria-label': 'Filter by storage' });
  const bar = h('div', { className: 'filters' });
  const grid = h('div', { className: 'grid' });
  const more = h('div', { className: 'row' });
  holder.append(ribbon, bar, grid, more);
  let version = 0;
  let shown = 0;

  const set = (change) => { Object.assign(filters, change); refresh(); };
  const query = (offset) => `/api/videos?${new URLSearchParams({
    ...(filters.q && { q: filters.q }), ...(filters.tag && { tag: filters.tag }), ...(filters.account && { account: filters.account }),
    ...(filters.favorite && { favorite: 1 }), sort: filters.sort, offset, limit: 60,
  })}`;

  async function loadMore() {
    const { videos, total } = await api('GET', query(shown));
    grid.append(...videos.map(card));
    shown += videos.length;
    more.replaceChildren(...(shown < total ? [h('button', { className: 'btn', style: 'margin:2rem auto 0', onclick: act(loadMore) }, `Show more (${total - shown} left)`)] : []));
  }

  refresh = async () => {
    const mine = ++version;
    const [{ videos, total }, tags] = await Promise.all([api('GET', query(0)), api('GET', '/api/tags'), loadAccounts()]);
    if (mine !== version) return;
    const holding = state.accounts.filter((a) => a.videos);
    ribbon.hidden = !holding.length;
    ribbon.replaceChildren(...holding.map((a) => {
      const button = h('button', {
        color: colorOf(a.id), 'aria-pressed': String(filters.account === a.id), title: `${a.name}: ${a.videos} videos`,
        onclick: () => set({ account: filters.account === a.id ? '' : a.id }),
      }, h('span', {}, a.name), h('span', { className: 'num' }, bytes(a.usedBytes)));
      button.style.flexGrow = a.usedBytes;
      return button;
    }));
    const filtered = filters.q || filters.tag || filters.account || filters.favorite;
    bar.hidden = !total && !filtered;
    bar.replaceChildren(
      h('button', { className: 'chip', 'aria-pressed': String(filters.favorite), onclick: () => set({ favorite: !filters.favorite }) }, '★ Favourites'),
      ...tags.slice(0, 20).map((t) => h('button', { className: 'chip', 'aria-pressed': String(filters.tag === t.name), onclick: () => set({ tag: filters.tag === t.name ? '' : t.name }) }, t.name)),
      h('select', { 'aria-label': 'Sort', onchange: (e) => set({ sort: e.target.value }) },
        [['newest', 'Newest'], ['oldest', 'Oldest'], ['title', 'Title'], ['longest', 'Longest'], ['largest', 'Largest']]
          .map(([value, text]) => h('option', { value, selected: value === filters.sort }, text))));
    shown = videos.length;
    grid.replaceChildren(...videos.map(card));
    more.replaceChildren(...(shown < total ? [h('button', { className: 'btn', style: 'margin:2rem auto 0', onclick: act(loadMore) }, `Show more (${total - shown} left)`)] : []));
    if (!total) grid.replaceChildren(filtered
      ? h('div', { className: 'empty' }, h('h1', {}, 'Nothing matches'), h('div', {}, h('button', { className: 'btn', onclick: () => { document.querySelector('.search').value = ''; set({ q: '', tag: '', account: '', favorite: false }); } }, 'Clear filters')))
      : h('div', { className: 'empty', style: 'grid-column:1/-1' }, h('h1', {}, 'No videos yet'),
        h('p', { className: 'soft' }, 'Paste a link or upload a file to save your first video. Connect Google Drive, MEGA or a bucket so files are kept there, and add the Firefox extension to save while you browse.'),
        h('div', { className: 'row' }, h('button', { className: 'btn main', onclick: openAdd }, 'Add video'), h('a', { className: 'btn', href: '#/storage' }, 'Connect storage'), h('a', { className: 'btn', href: '#/extension' }, 'Get the extension'))));
  };
  await refresh();
}

/* ---------- one video ---------- */

async function videoPage(holder, id) {
  let video = await api('GET', `/api/videos/${id}`);
  await loadAccounts();
  document.title = `${video.title} · VidVault`;
  const about = h('div', { className: 'about' });
  const side = h('div', { className: 'side' });
  const player = h('video', {
    controls: true, autoplay: true, playsInline: true, src: `/api/videos/${id}/stream`, poster: `/api/videos/${id}/thumb`,
    onerror: () => toast('This video could not be played. Its storage may be unavailable.'),
  });
  holder.append(h('div', { className: 'watch' }, h('div', {}, player, about), side));

  const patch = async (change) => { video = await api('PATCH', `/api/videos/${id}`, change); draw(); };

  function edit() {
    dialog('Edit details', (close) => h('form', {
      onsubmit: act(async (e) => {
        const data = new FormData(e.target);
        await patch({ title: data.get('title'), description: data.get('description'), tags: data.get('tags').split(',').map((t) => t.trim()).filter(Boolean) });
        close();
      }),
    },
    field('Title', { name: 'title', value: video.title, required: true, maxLength: 300 }),
    field('Tags', { name: 'tags', value: video.tags.join(', ') }, 'Separate tags with commas.'),
    h('label', { className: 'field' }, 'Description', h('textarea', { name: 'description', maxLength: 5000, value: video.description })),
    h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Save details'))));
  }

  function addCopy() {
    const free = state.accounts.filter((a) => !video.copies.some((c) => c.accountId === a.id));
    dialog('Copy to other storage', (close) => (free.length ? h('form', {
      onsubmit: act(async (e) => {
        const data = new FormData(e.target);
        await api('POST', `/api/videos/${id}/copies`, { accountId: data.get('to'), ...(data.get('from') && { moveFrom: data.get('from') }) });
        close(); toast('Copying. Follow it under Activity.'); pollJobs();
      }),
    },
    field('Copy to', { name: 'to', options: free.map((a) => h('option', { value: a.id }, a.name)) }),
    field('Afterwards', { name: 'from', options: [h('option', { value: '' }, 'Keep every copy'), ...video.copies.map((c) => h('option', { value: c.id }, `Remove it from ${c.name}`))] }),
    h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Start copying')))
      : h('div', { className: 'stack' }, h('p', {}, 'Every connected storage already has this video.'), h('div', { className: 'row end' }, h('a', { className: 'btn main', href: '#/storage', onclick: close }, 'Connect more storage')))));
  }

  function draw() {
    about.replaceChildren(
      h('h1', {}, video.title),
      h('div', { className: 'row' },
        h('button', { className: 'btn', 'aria-pressed': String(video.favorite), onclick: act(() => patch({ favorite: !video.favorite })) }, video.favorite ? '★ Favourite' : '☆ Favourite'),
        h('button', { className: 'btn', onclick: edit }, 'Edit details'),
        h('a', { className: 'btn', href: `/api/videos/${id}/stream?download=1`, download: '' }, 'Download'),
        h('button', {
          className: 'btn bad', onclick: () => confirmDialog('Delete this video?', `The file is also deleted from ${video.copies.map((c) => c.name).join(' and ')}. This cannot be undone.`, 'Delete video',
            async () => { player.removeAttribute('src'); player.load(); await api('DELETE', `/api/videos/${id}`); location.hash = '#/'; toast('Video deleted.'); }),
        }, 'Delete')),
      video.tags.length ? h('div', { className: 'row' }, video.tags.map((t) => h('button', { className: 'chip', onclick: () => { state.filters.tag = t; location.hash = '#/'; } }, t))) : '',
      video.description ? h('p', { className: 'text' }, video.description) : '');
    side.replaceChildren(
      h('section', {}, h('h2', {}, 'Stored in'),
        h('div', {}, video.copies.map((c) => h('div', { className: 'line' },
          h('span', { className: 'dot', color: colorOf(c.accountId) }), h('span', { className: 'grow' }, c.name),
          video.copies.length > 1 && h('button', {
            className: 'btn small bad', onclick: () => confirmDialog('Remove this copy?', `The file is deleted from ${c.name}. The other copies stay.`, 'Remove copy',
              async () => { await api('DELETE', `/api/videos/${id}/copies/${c.id}`); await refresh(); }),
          }, 'Remove')))),
        h('div', {}, h('button', { className: 'btn', onclick: addCopy }, 'Copy or move'))),
      h('section', {}, h('h2', {}, 'Details'), h('div', {},
        [['Length', clock(video.duration)], ['Picture', video.width && `${video.width} × ${video.height}`], ['Size', bytes(video.size)], ['Saved', new Date(video.createdAt).toLocaleString()]]
          .filter(([, v]) => v).map(([k, v]) => h('div', { className: 'line' }, h('span', { className: 'soft grow' }, k), h('span', { className: 'num' }, v))),
        video.pageUrl && /^https?:/.test(video.pageUrl) && h('div', { className: 'line' }, h('span', { className: 'soft grow' }, 'Source'), h('a', { href: video.pageUrl, target: '_blank', rel: 'noopener noreferrer' }, video.site)))));
  }
  refresh = async () => { video = await api('GET', `/api/videos/${id}`); await loadAccounts(); draw(); };
  draw();
}

/* ---------- adding ---------- */

const CHUNK = 8 * 1024 * 1024;
const uploads = new Map(); // shown under Activity until the server takes over

async function uploadFile(file, options) {
  const entry = { title: file.name, progress: 0, error: null };
  const key = Symbol(file.name);
  uploads.set(key, entry);
  drawJobs();
  try {
    const { id } = await api('POST', '/api/uploads');
    for (let offset = 0; offset < file.size;) {
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(`/api/uploads/${id}?offset=${offset}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file.slice(offset, offset + CHUNK) });
          const data = await res.json();
          if (!res.ok) throw Object.assign(new Error(data.error), { final: res.status === 413 || res.status === 401 });
          offset = data.size;
          break;
        } catch (err) {
          if (err.final || attempt >= 4) throw err;
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        }
      }
      entry.progress = offset / file.size;
      drawJobs();
    }
    await api('POST', `/api/uploads/${id}/complete`, { title: file.name.replace(/\.[^.]+$/, ''), ...options });
    uploads.delete(key);
  } catch (err) {
    entry.error = err.message;
    toast(`${file.name}: ${err.message}`);
  }
  pollJobs();
}

function openAdd() {
  dialog('Add video', (close) => {
    let files = [];
    const url = field('Link to a video or a page with one', { type: 'url', name: 'url', placeholder: 'https://' });
    const list = h('span', {}, 'Drop video files here, or choose them');
    const pick = (chosen) => { files = [...chosen]; list.textContent = files.length ? files.map((f) => f.name).join(', ') : 'Drop video files here, or choose them'; };
    const input = h('input', { type: 'file', accept: 'video/*,.mkv', multiple: true, hidden: true, onchange: () => pick(input.files) });
    const drop = h('label', {
      className: 'drop', tabIndex: 0,
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } },
      ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); }, ondragleave: () => drop.classList.remove('over'),
      ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); pick(e.dataTransfer.files); },
    }, input, list);
    const target = field('Store in', { name: 'account', options: accountOptions() });
    return h('form', {
      onsubmit: act(async (e) => {
        const data = new FormData(e.target);
        const accountId = data.get('account');
        if (!data.get('url') && !files.length) throw new Error('Paste a link or choose a file first.');
        if (data.get('url')) await api('POST', '/api/import', { candidates: [{ mode: 'auto', url: data.get('url') }], pageUrl: data.get('url'), accountId });
        for (const file of files) uploadFile(file, { accountId });
        close(); location.hash = '#/activity'; pollJobs();
      }),
    }, url, drop, target, h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Save video')));
  });
}

/* ---------- activity ---------- */

let drawJobs = () => {};
let jobTimer;

async function pollJobs() {
  clearTimeout(jobTimer);
  if (!shell) return;
  try {
    const before = new Map(state.jobs.map((j) => [j.id, j.status]));
    state.jobs = await api('GET', '/api/jobs');
    const active = state.jobs.filter((j) => ['queued', 'running'].includes(j.status)).length + [...uploads.values()].filter((u) => !u.error).length;
    shell.badge.hidden = !active;
    shell.badge.textContent = active;
    drawJobs();
    const finished = state.jobs.filter((j) => j.status === 'done' && ['queued', 'running'].includes(before.get(j.id)));
    if (finished.length) refresh();
    jobTimer = setTimeout(pollJobs, active ? 1200 : 8000);
  } catch { jobTimer = setTimeout(pollJobs, 8000); }
}

async function activityPage(holder) {
  const list = h('div');
  const clear = h('button', { className: 'btn', onclick: act(async () => { await api('DELETE', '/api/jobs'); for (const [k, u] of uploads) if (u.error) uploads.delete(k); await pollJobs(); }) }, 'Clear finished');
  holder.append(h('div', { className: 'stack' }, h('div', { className: 'row' }, h('h1', { className: 'grow' }, 'Activity'), clear), list));
  const bar = (value) => { const p = h('progress', { max: 1 }); if (value !== null) p.value = value; return p; };
  drawJobs = () => {
    if (!list.isConnected) return;
    clear.hidden = !state.jobs.some((j) => !['queued', 'running'].includes(j.status));
    const rows = [
      ...[...uploads.values()].map((u) => h('div', { className: 'job' }, h('div', { className: 'title' }, u.title),
        u.error ? h('p', { className: 'err' }, u.error) : [bar(u.progress), h('span', { className: 'hint' }, 'Sending from this browser. Keep this tab open.')])),
      ...state.jobs.map((j) => h('div', { className: 'job' },
        h('div', { className: 'row' },
          h('div', { className: 'title grow' }, j.status === 'done' && j.videoId ? h('a', { href: `#/v/${j.videoId}` }, j.title) : j.title),
          ['queued', 'running'].includes(j.status) && h('button', { className: 'btn small', onclick: act(async () => { await api('POST', `/api/jobs/${j.id}/cancel`); await pollJobs(); }) }, 'Cancel'),
          ['error', 'cancelled'].includes(j.status) && h('button', { className: 'btn small', onclick: act(async () => { await api('POST', `/api/jobs/${j.id}/retry`); await pollJobs(); }) }, 'Try again')),
        j.status === 'running' && bar(j.progress),
        h('span', { className: j.status === 'error' ? 'err' : 'hint' },
          { queued: 'Waiting', running: j.stage + (j.progress !== null ? ` ${Math.round(j.progress * 100)}%` : ''), done: `${j.kind === 'copy' ? 'Copied' : 'Saved'} ${ago(j.updatedAt)}`, cancelled: 'Cancelled', error: j.error }[j.status]))),
    ];
    list.replaceChildren(...(rows.length ? rows : [h('p', { className: 'soft' }, 'Videos being saved or copied show up here.')]));
  };
  drawJobs();
  await pollJobs();
}

/* ---------- storage ---------- */

const GB = 1024 ** 3;
const limitField = (value) => field('Space limit in GB (optional)', { type: 'number', name: 'limit', min: 1, step: 'any', value: value ? value / GB : '' }, 'VidVault will not store more than this here.');
const readLimit = (data) => (data.get('limit') ? Math.round(Number(data.get('limit')) * GB) : null);

const CONNECT = {
  gdrive: ({ redirectUri }) => ({
    intro: h('div', { className: 'stack' },
      h('p', {}, 'Google needs you to register this website once. It is free:'),
      h('ol', { className: 'steps' },
        h('li', {}, 'Open ', h('a', { href: 'https://console.cloud.google.com/apis/library/drive.googleapis.com', target: '_blank', rel: 'noopener' }, 'Google Cloud Console'), ', create a project and enable the Google Drive API.'),
        h('li', {}, 'Set up the OAuth consent screen as External, then publish the app. While it is in testing, Google signs you out every 7 days.'),
        h('li', {}, 'Under Credentials, create an OAuth client ID of type Web application with this redirect address:', h('span', { className: 'code' }, redirectUri))),
      h('p', { className: 'hint' }, 'VidVault can only see files it creates, not the rest of your Drive.')),
    fields: [field('Client ID', { name: 'clientId', required: true }), field('Client secret', { name: 'clientSecret', type: 'password', required: true, autocomplete: 'off' })],
    button: 'Continue to Google',
  }),
  mega: () => ({
    intro: h('p', { className: 'hint' }, 'Your password is used once to sign in and is not stored. Files go in a VidVault folder.'),
    fields: [field('Email', { name: 'email', type: 'email', required: true, autocomplete: 'off' }), field('Password', { name: 'password', type: 'password', required: true, autocomplete: 'off' }),
      field('Two-factor code', { name: 'code', inputMode: 'numeric', autocomplete: 'one-time-code' }, 'Only if your account uses one.')],
    button: 'Connect MEGA',
  }),
  s3: () => ({
    intro: h('p', { className: 'hint' }, 'Works with Cloudflare R2, Backblaze B2, Wasabi, AWS S3, MinIO and others.'),
    fields: [field('Endpoint', { name: 'endpoint', type: 'url', placeholder: 'https://…' }, 'Leave empty for AWS.'), field('Region', { name: 'region', placeholder: 'auto' }),
      field('Bucket', { name: 'bucket', required: true }), field('Access key ID', { name: 'accessKeyId', required: true, autocomplete: 'off' }),
      field('Secret access key', { name: 'secretAccessKey', type: 'password', required: true, autocomplete: 'off' }), field('Folder inside the bucket (optional)', { name: 'prefix' })],
    button: 'Connect bucket',
  }),
};

async function openConnect(type, existing) {
  const info = type === 'gdrive' ? await api('GET', '/api/accounts/gdrive/redirect-uri') : {};
  const { intro, fields, button } = CONNECT[type](info);
  dialog(existing ? `Reconnect ${existing.name}` : `Connect ${TYPE_NAMES[type]}`, (close) => h('form', {
    onsubmit: act(async (e) => {
      const data = new FormData(e.target);
      const body = Object.fromEntries([...data].filter(([k, v]) => k !== 'limit' && v !== ''));
      const result = await api('POST', `/api/accounts/${type}`, { ...body, name: existing?.name ?? body.name, ...(existing ? { reconnect: existing.id } : { limitBytes: readLimit(data) }) });
      if (result.url) { location.href = result.url; return; }
      close(); toast('Storage connected.'); route();
    }),
  }, intro, !existing && field('Name', { name: 'name', value: TYPE_NAMES[type] === 'S3-compatible' ? 'My bucket' : TYPE_NAMES[type], required: true, maxLength: 60 }), fields, !existing && limitField(),
  h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, button))));
}

async function storagePage(holder, _id, params) {
  if (params.has('error')) toast(params.get('error'));
  if (params.has('connected')) toast('Google Drive connected.');
  if (params.size) history.replaceState(null, '', '#/storage');
  const list = h('div', {}, h('p', { className: 'soft' }, 'Checking your storage…'));
  const service = (type, text) => h('button', { onclick: act(() => openConnect(type)) }, h('b', {}, TYPE_NAMES[type]), h('span', {}, text));
  holder.append(h('div', { className: 'stack', style: 'gap:1.75rem' },
    h('h1', {}, 'Storage'), list,
    h('section', { className: 'stack' }, h('h2', {}, 'Connect storage'), h('div', { className: 'services' },
      service('gdrive', '15 GB free, shared with Gmail and Photos'), service('mega', '20 GB free, encrypted'), service('s3', 'R2, B2, Wasabi, AWS, MinIO')),
    h('p', { className: 'hint' }, 'You can connect several accounts of the same service. New videos go to the cloud account with the most free space unless you choose one.'))));

  refresh = async () => {
    await loadAccounts(true);
    list.replaceChildren(...state.accounts.map((a) => {
      const rename = () => dialog(`Edit ${a.name}`, (close) => h('form', {
        onsubmit: act(async (e) => { const d = new FormData(e.target); await api('PATCH', `/api/accounts/${a.id}`, { name: d.get('name'), limitBytes: readLimit(d) }); close(); await refresh(); }),
      }, field('Name', { name: 'name', value: a.name, required: true, maxLength: 60 }), limitField(a.limitBytes),
      h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'), h('button', { className: 'btn main' }, 'Save changes'))));
      const remove = () => confirmDialog(`Disconnect ${a.name}?`, a.videos ? `Its files stay in the account, but videos stored only there disappear from the gallery. It holds ${a.videos}.` : 'It holds no videos.', 'Disconnect',
        async () => { await api('DELETE', `/api/accounts/${a.id}?force=1`); await refresh(); });
      return h('div', { className: 'account' },
        h('div', { className: 'row' }, h('span', { className: 'dot', color: colorOf(a.id) }), h('b', {}, a.name), h('span', { className: 'soft grow' }, a.name === TYPE_NAMES[a.type] ? '' : TYPE_NAMES[a.type]),
          a.type !== 'local' && h('button', { className: 'btn small', onclick: act(() => openConnect(a.type, a)) }, 'Reconnect'),
          h('button', { className: 'btn small', onclick: rename }, 'Edit'), h('button', { className: 'btn small bad', onclick: remove }, 'Disconnect')),
        a.total !== null && h('progress', { max: 1, value: a.total ? 1 - (a.free ?? 0) / a.total : 0, color: colorOf(a.id) }),
        h('span', { className: a.error ? 'err' : 'hint num' }, a.error ?? [`${a.videos} ${a.videos === 1 ? 'video' : 'videos'}, ${bytes(a.usedBytes)}`, a.free !== null && `${bytes(a.free)} free${a.total ? ` of ${bytes(a.total)}` : ''}`].filter(Boolean).join(' · ')));
    }));
  };
  await refresh();
}

/* ---------- extension ---------- */

async function extensionPage(holder) {
  const list = h('div');
  const made = h('div');
  holder.append(h('div', { className: 'stack', style: 'gap:1.75rem' },
    h('h1', {}, 'Firefox extension'),
    h('ol', { className: 'steps' },
      h('li', {}, 'Install the extension from the ', h('code', {}, 'extension'), ' folder. The README has the steps.'),
      h('li', {}, 'Create a key below.'),
      h('li', {}, 'Open the extension’s settings and paste this address and the key:', h('span', { className: 'code' }, location.origin))),
    h('form', {
      className: 'row',
      onsubmit: act(async (e) => {
        const { token } = await api('POST', '/api/tokens', { name: new FormData(e.target).get('name') });
        made.replaceChildren(h('div', { className: 'stack' }, h('p', {}, 'Copy this key now. It is shown only once.'), h('span', { className: 'code', id: 'new-key' }, token)));
        await draw();
      }),
    }, h('input', { name: 'name', 'aria-label': 'Key name', value: 'Firefox', required: true, maxLength: 100, style: 'max-width:16rem' }), h('button', { className: 'btn main' }, 'Create key')),
    made, h('section', { className: 'stack' }, h('h2', {}, 'Keys'), list),
    h('div', {}, h('button', { className: 'btn', onclick: act(async () => { await api('POST', '/api/logout'); renderLogin(); }) }, 'Sign out of VidVault'))));
  async function draw() {
    const tokens = await api('GET', '/api/tokens');
    list.replaceChildren(...(tokens.length ? tokens.map((t) => h('div', { className: 'line' }, h('span', { className: 'grow' }, t.name), h('span', { className: 'hint' }, t.lastUsedAt ? `Used ${ago(t.lastUsedAt)}` : 'Never used'),
      h('button', { className: 'btn small bad', onclick: () => confirmDialog('Remove this key?', 'The browser using it can no longer save videos here.', 'Remove key', async () => { await api('DELETE', `/api/tokens/${t.id}`); await draw(); }) }, 'Remove')))
      : [h('p', { className: 'soft' }, 'No keys yet.')]));
  }
  await draw();
}

/* ---------- start ---------- */

async function enter() {
  await loadAccounts();
  renderShell();
  await route();
  pollJobs();
}
addEventListener('hashchange', route);
addEventListener('signed-out', () => { if (shell) renderLogin(); });
const { signedIn } = await api('GET', '/api/session');
if (signedIn) await enter(); else renderLogin();

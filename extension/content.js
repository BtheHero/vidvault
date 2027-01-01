'use strict';
/* globals browser */
(() => {
  if (window.vidvaultScan) return;

  const ask = async (message) => {
    const { value, error } = await browser.runtime.sendMessage(message);
    if (error) throw new Error(error);
    return value;
  };

  let cached = { at: 0, list: [] };
  function findVideos() {
    if (Date.now() - cached.at < 1500) return cached.list;
    const list = [];
    const visit = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.localName === 'video') list.push(el);
        const shadow = el.openOrClosedShadowRoot;
        if (shadow) visit(shadow);
      }
    };
    visit(document);
    cached = { at: Date.now(), list };
    return list;
  }

  const describe = (video) => ({
    src: video.currentSrc || video.src || '',
    frameUrl: location.href,
    time: video.currentTime,
    duration: Number.isFinite(video.duration) ? video.duration : null,
    width: video.videoWidth, height: video.videoHeight,
    area: video.clientWidth * video.clientHeight,
    poster: /^https?:/.test(video.poster) ? video.poster : null,
    drm: Boolean(video.mediaKeys),
  });

  // Called by the popup in every frame.
  window.vidvaultScan = () => { cached.at = 0; return findVideos().filter((v) => v.currentSrc || v.src).map(describe); };

  /* ---------- right-click: images, and frames of videos ---------- */

  const isImage = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/i;
  const full = (address) => { try { return new URL(address, document.baseURI).href; } catch { return ''; } };
  /** The largest version that the page offers of an image, from its srcset. */
  function largest(img, shown) {
    const sets = [img, ...(img.parentNode?.localName === 'picture' ? img.parentNode.querySelectorAll('source') : [])]
      .map((el) => [...(el.getAttribute('srcset') ?? '').matchAll(/([^\s,]\S*[^\s,])(?:\s+([\d.]+)[wx])?\s*(?:,|$)/g)].map(([, url, size]) => ({ url: full(url), size: Number(size ?? 1) })));
    const set = sets.find((s) => s.some((x) => x.url === shown)) ?? [];
    return set.sort((a, b) => b.size - a.size)[0]?.url ?? null;
  }
  function describeImage(img) {
    const src = img.currentSrc || img.src;
    const link = img.closest('a')?.href;
    let linked = null;
    try { if (isImage.test(new URL(link).pathname)) linked = link; } catch { /* no link */ }
    return { src, best: largest(img, src), linked, alt: img.alt || img.title || '', frameUrl: location.href };
  }

  /** Everything at a point, the top one first. Sites often put a see-through layer over their videos and images. */
  function* stack(root, x, y, seen = new Set()) {
    for (const el of root.elementsFromPoint(x, y)) {
      if (seen.has(el)) continue;
      seen.add(el);
      const shadow = el.openOrClosedShadowRoot;
      if (shadow) yield* stack(shadow, x, y, seen);
      yield el;
    }
  }
  /** The frame that a video shows now. */
  function capture(video) {
    if (video.mediaKeys) throw new Error('This video is copy-protected, so its frames cannot be saved.');
    if (video.readyState < 2 || !video.videoWidth) throw new Error('The video shows no picture yet. Press play first.');
    const canvas = Object.assign(document.createElement('canvas'), { width: video.videoWidth, height: video.videoHeight });
    canvas.getContext('2d').drawImage(video, 0, 0);
    return { canvas, time: Number.isFinite(video.duration) ? video.currentTime : null };
  }

  let under = { at: 0 }; // what was right-clicked last
  let dropFrame;
  function look(event) {
    if (event.type === 'mousedown' ? event.button !== 2 : Date.now() - under.at < 1000) return;
    clearTimeout(dropFrame);
    const all = [...stack(document, event.clientX, event.clientY)];
    const video = all.find((el) => el.localName === 'video') ?? null;
    const img = all.find((el) => el.localName === 'img' && (el.currentSrc || el.src) && el.clientWidth >= 60 && el.clientHeight >= 60);
    under = { at: Date.now(), video, image: img ? describeImage(img) : null, frame: null };
    // The video plays on while the menu is open, so its picture is taken now.
    if (video) try { under.frame = capture(video); } catch { /* said when it is asked for */ }
    dropFrame = setTimeout(() => { under.frame = null; }, 60_000);
  }
  window.addEventListener('mousedown', look, true);
  window.addEventListener('contextmenu', look, true);

  // The rest is called by the right-click menu.
  window.vidvaultUnder = () => ({ video: Boolean(under.video), image: Boolean(under.image) });
  const answer = (work) => async (...args) => { try { await work(...args); return { ok: true }; } catch (err) { return { error: err.message }; } };
  /** src: the image that Firefox names, or null for one under a layer. */
  window.vidvaultSaveImage = answer(async (src) => {
    const image = under.image && (!src || under.image.src === src) ? under.image : { src, frameUrl: location.href };
    // Only the page can read what it made itself.
    const blob = /^(blob|data):/.test(image.src) ? await (await fetch(image.src)).blob() : null;
    await ask({ type: 'saveImage', image, blob });
  });
  window.vidvaultSaveFrame = answer(async (src) => {
    const video = under.video ?? findVideos().find((v) => v.currentSrc === src);
    if (!video) throw new Error('The video is no longer on the page.');
    const { canvas, time } = under.frame ?? capture(video);
    const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.95); });
    if (!blob) throw new Error('Firefox could not read this frame.');
    await ask({ type: 'saveFrame', blob, time });
  });

  /** The file itself when the page built it in memory; null for ordinary streaming players. */
  async function wholeBlob(src) {
    if (!src.startsWith('blob:')) return null;
    try {
      const blob = await (await fetch(src)).blob();
      return blob.size ? blob : null;
    } catch { return null; }
  }
  window.vidvaultSave = async (video) => ask({ type: 'savePlayer', video, blob: await wholeBlob(video.src) });

  /* ---------- the button on players ---------- */

  let host, button, current, hideTimer, busy = false;
  function build() {
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;display:none';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = 'button{all:unset;box-sizing:border-box;cursor:pointer;max-width:280px;padding:7px 12px;border-radius:8px;background:#c8391f;color:#fff;font:600 13px/1.3 system-ui,sans-serif;box-shadow:0 2px 10px rgb(0 0 0/.4)}button:hover{background:#ad2f18}button:focus-visible{outline:2px solid #fff}';
    button = document.createElement('button');
    button.addEventListener('click', onSave);
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click', 'dblclick']) host.addEventListener(type, (e) => e.stopPropagation());
    shadow.append(style, button);
    document.documentElement.append(host);
  }

  async function onSave(event) {
    event.preventDefault();
    if (busy || !event.isTrusted) return;
    busy = true;
    try {
      button.textContent = 'Saving…';
      await window.vidvaultSave(describe(current));
      button.textContent = 'Saving. Keep Firefox open';
    } catch (err) { button.textContent = err.message; }
    setTimeout(() => { busy = false; host.style.display = 'none'; }, 3500);
  }

  let last = 0;
  function onMove(event) {
    if (busy || Date.now() - last < 120) return;
    last = Date.now();
    if (host && event.target === host) { clearTimeout(hideTimer); return; }
    const hit = findVideos().find((v) => {
      const r = v.getBoundingClientRect();
      return r.width >= 200 && r.height >= 110 && event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
    });
    if (!hit || hit.mediaKeys || !(hit.currentSrc || hit.src)) return;
    if (!host?.isConnected) build();
    current = hit;
    const box = hit.getBoundingClientRect();
    button.textContent = 'Save to VidVault';
    host.style.left = `${Math.max(8, box.left + 12)}px`;
    host.style.top = `${Math.max(8, box.top + 12)}px`;
    host.style.display = 'block';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!busy) host.style.display = 'none'; }, 2200);
  }

  const toggle = async () => {
    const { site, showButton = true } = await browser.storage.local.get(['site', 'showButton']);
    document.removeEventListener('pointermove', onMove, true);
    if (site && location.href.startsWith(site)) gallery();
    else if (site && showButton) document.addEventListener('pointermove', onMove, { capture: true, passive: true });
    if (host) host.style.display = 'none';
  };

  /* ---------- the person's own gallery ---------- */

  let introduced = false;
  function gallery() {
    if (introduced || window !== window.top) return;
    introduced = true;
    const KEY = 'vidvault.accounts';
    const sync = async () => {
      // No entry at all means that the browser cleared the site's data. Disconnecting everything leaves an empty list.
      if (localStorage.getItem(KEY) === null) {
        const accounts = await ask({ type: 'backup' });
        if (!accounts?.length || localStorage.getItem(KEY) !== null) return;
        localStorage.setItem(KEY, JSON.stringify(accounts));
        document.documentElement.setAttribute('data-vidvault-restored', '');
        window.dispatchEvent(new Event('vidvault:restored'));
      }
      await ask({ type: 'sync', accounts: JSON.parse(localStorage.getItem(KEY)) });
    };
    window.addEventListener('vidvault:accounts', () => sync().catch(() => {}));
    window.addEventListener('vidvault:save-link', (e) => { const { link, choice } = JSON.parse(e.detail); ask({ type: 'saveLink', link, choice }).catch(() => {}); });
    document.documentElement.setAttribute('data-vidvault-extension', '');
    window.dispatchEvent(new Event('vidvault:extension'));
    sync().catch(() => {});
  }

  browser.storage.onChanged.addListener((changes) => { if ('site' in changes || 'showButton' in changes) toggle(); });
  toggle();
})();

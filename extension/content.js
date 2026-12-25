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
    const sync = () => ask({ type: 'sync', accounts: JSON.parse(localStorage.getItem('vidvault.accounts') ?? '[]') }).catch(() => {});
    window.addEventListener('vidvault:accounts', sync);
    window.addEventListener('vidvault:save-link', (e) => { const { link, choice } = JSON.parse(e.detail); ask({ type: 'saveLink', link, choice }).catch(() => {}); });
    document.documentElement.setAttribute('data-vidvault-extension', '');
    window.dispatchEvent(new Event('vidvault:extension'));
    sync();
  }

  browser.storage.onChanged.addListener((changes) => { if ('site' in changes || 'showButton' in changes) toggle(); });
  toggle();
})();

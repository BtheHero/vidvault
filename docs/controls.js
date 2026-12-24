import { clock, h } from './ui.js';

const ICONS = {
  play: 'M8 5v14l11-7z', pause: 'M7 5h4v14H7zM13 5h4v14h-4z',
  sound: 'M4 9v6h4l5 4V5L8 9zM15.5 8.5a5 5 0 0 1 0 7l1.2 1.2a6.7 6.7 0 0 0 0-9.4z',
  muted: 'M4 9v6h4l5 4V5L8 9zM21 9.9 19.6 8.5l-2.100 2.100-2.100-2.100L14 9.900l2.100 2.100-2.100 2.100 1.400 1.400 2.100-2.100 2.100 2.100 1.400-1.400-2.100-2.100z',
  small: 'M3 5h18v14H3zM5 7v10h14V7zM12 12h6v4h-6z',
  full: 'M5 5h6v2H7v4H5zM13 5h6v6h-2V7h-4zM5 13h2v4h4v2H5zM17 13h2v6h-6v-2h4z',
  leave: 'M9 5h2v6H5V9h4zM13 5h2v4h4v2h-6zM5 13h6v6H9v-4H5zM13 13h6v2h-4v4h-2z',
};
const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
};
const time = (seconds) => clock(Math.floor(seconds)) || '0:00';
const clamp = (value, max) => Math.max(0, Math.min(max, value));
const VOLUME = 'vidvault.volume';

/**
 * Puts a <video> in a frame with our own controls, because browsers do not let a page add pictures to theirs.
 * frames() returns the current source of preview pictures, or null.
 */
export function withControls(video, { frames, length, signal }) {
  const total = () => (Number.isFinite(video.duration) && video.duration) || length || 0;
  const control = (name, label, onclick) => {
    const el = h('button', { type: 'button', onclick });
    el.set = (n, l) => { if (el.title !== l) { el.replaceChildren(icon(n)); el.title = l; el.ariaLabel = l; } };
    el.set(name, label);
    return el;
  };
  const toggle = () => (video.paused || video.ended ? video.play().catch(() => {}) : video.pause());
  const jump = (seconds) => { video.currentTime = clamp(video.currentTime + seconds, total()); };

  const play = control('play', 'Play', toggle);
  const big = control('play', 'Play', toggle);
  big.className = 'big';
  big.tabIndex = -1;
  const mute = control('sound', 'Mute', () => { video.muted = !video.muted; if (!video.muted && !video.volume) video.volume = 0.5; });
  const volume = h('input', { type: 'range', min: 0, max: 1, step: 0.05, 'aria-label': 'Volume', oninput: () => { video.volume = volume.value; video.muted = false; } });
  const now = h('span', { className: 'num' });
  const speed = h('select', { 'aria-label': 'Speed', title: 'Speed', onchange: () => { video.playbackRate = Number(speed.value); } },
    [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((v) => h('option', { value: v, selected: v === 1 }, `${v}×`)));
  const small = document.pictureInPictureEnabled && video.requestPictureInPicture && control('small', 'Picture in picture',
    () => (document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture()).catch(() => {}));
  const whole = control('full', 'Full screen', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (box.requestFullscreen) box.requestFullscreen().catch(() => {});
    else video.webkitEnterFullscreen?.(); // iPhones only allow the video itself
  });

  const picture = h('div', { className: 'picture' });
  const moment = h('span', { className: 'num' });
  const preview = h('div', { className: 'preview', hidden: true, 'aria-hidden': 'true' }, picture, moment);
  const seek = h('div', { className: 'seek', role: 'slider', tabIndex: 0, 'aria-label': 'Position', 'aria-valuemin': 0 },
    h('div', { className: 'track' }, h('i', { className: 'loaded' }), h('i', { className: 'done' })), h('i', { className: 'knob' }));
  const box = h('div', { className: 'player paused' }, video, big, h('div', { className: 'controls' },
    preview, seek, h('div', { className: 'buttons' }, play, mute, volume, now, h('span', { className: 'grow' }), speed, small, whole)));

  let dragging = null; // where the drag is now, in seconds
  function draw() {
    const at = dragging ?? video.currentTime;
    const all = total();
    const part = (t) => (all ? clamp(t / all, 1) : 0);
    let loaded = 0;
    for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= at + 0.5) loaded = video.buffered.end(i);
    seek.style.setProperty('--at', part(at));
    seek.style.setProperty('--loaded', part(loaded));
    seek.setAttribute('aria-valuemax', Math.floor(all));
    seek.setAttribute('aria-valuenow', Math.floor(at));
    seek.setAttribute('aria-valuetext', `${time(at)} of ${time(all)}`);
    now.textContent = `${time(at)} / ${time(all)}`;
    const idle = video.paused || video.ended;
    play.set(idle ? 'play' : 'pause', idle ? 'Play' : 'Pause');
    const silent = video.muted || !video.volume;
    mute.set(silent ? 'muted' : 'sound', silent ? 'Unmute' : 'Mute');
    volume.value = silent ? 0 : video.volume;
    speed.value = video.playbackRate;
    box.classList.toggle('paused', idle);
  }

  /* ---------- previews ---------- */
  const pointAt = (event) => {
    const { left, width } = seek.getBoundingClientRect();
    return clamp((event.clientX - left) / width, 1) * total();
  };
  let shown = null; // the spot whose picture is wanted
  function peek(at) {
    if (!total()) return;
    moment.textContent = time(at);
    preview.hidden = false;
    const spot = Math.floor(at / Math.max(1, total() / 300)); // nearby positions share a picture
    if (spot !== shown) {
      shown = spot;
      picture.classList.add('late');
      frames()?.get(at, total(), (canvas, rough) => {
        picture.replaceChildren(...(canvas ? [canvas] : []));
        picture.classList.toggle('late', rough);
        place(at);
      });
    }
    place(at);
  }
  function place(at) {
    const room = seek.clientWidth;
    const half = preview.offsetWidth / 2;
    preview.style.left = `${seek.offsetLeft + Math.max(half, Math.min(room - half, (at / total()) * room))}px`;
  }
  const hide = () => { if (dragging === null) { preview.hidden = true; shown = null; frames()?.forget(); } };
  // Playing comes first: while the player waits for data, no pictures are made.
  const ready = async () => { while (!video.paused && video.readyState < 3 && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 200)); };
  const prepare = () => frames()?.prepare(total(), ready);
  video.addEventListener('playing', prepare);

  seek.addEventListener('pointerenter', prepare);
  seek.addEventListener('pointermove', (e) => { const at = pointAt(e); if (dragging !== null) { dragging = at; draw(); } peek(at); });
  seek.addEventListener('pointerleave', hide);
  seek.addEventListener('pointerdown', (e) => {
    if (e.button || !total()) return;
    seek.setPointerCapture(e.pointerId);
    dragging = pointAt(e);
    draw();
    peek(dragging);
  });
  const drop = (e) => {
    if (dragging === null) return;
    if (e.type === 'pointerup') video.currentTime = dragging;
    dragging = null;
    if (e.pointerType !== 'mouse' || !seek.matches(':hover')) hide();
    draw();
  };
  seek.addEventListener('pointerup', drop);
  seek.addEventListener('pointercancel', drop);

  /* ---------- showing and hiding ---------- */
  let timer;
  const wake = () => {
    box.classList.remove('quiet');
    clearTimeout(timer);
    timer = setTimeout(() => { if (dragging === null && preview.hidden && !box.querySelector('.controls :focus-visible')) box.classList.add('quiet'); else wake(); }, 2500);
  };
  box.addEventListener('pointermove', wake);
  box.addEventListener('pointerdown', wake);
  box.addEventListener('focusin', wake);
  box.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && dragging === null) box.classList.add('quiet'); });
  let wasQuiet = false;
  box.addEventListener('pointerdown', () => { wasQuiet = box.classList.contains('quiet'); }, { capture: true });
  // A tap first brings the controls back; a click plays or pauses.
  video.addEventListener('click', (e) => { if (e.pointerType !== 'touch') toggle(); else if (!wasQuiet) box.classList.add('quiet'); });
  video.addEventListener('dblclick', () => whole.click());

  for (const type of ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'play', 'pause', 'ended', 'seeking', 'volumechange', 'ratechange', 'emptied']) video.addEventListener(type, draw);
  for (const [type, waiting] of [['loadstart', true], ['waiting', true], ['seeking', true], ['playing', false], ['canplay', false], ['seeked', false], ['error', false]]) {
    video.addEventListener(type, () => box.classList.toggle('waiting', waiting));
  }
  video.volume = clamp(Number(localStorage.getItem(VOLUME) ?? 1) || 0, 1);
  video.addEventListener('volumechange', () => { if (!video.muted) localStorage.setItem(VOLUME, video.volume); });

  document.addEventListener('fullscreenchange', () => { const on = document.fullscreenElement === box; whole.set(on ? 'leave' : 'full', on ? 'Leave full screen' : 'Full screen'); }, { signal });
  document.addEventListener('keydown', (e) => {
    const inside = box.contains(e.target);
    if (e.ctrlKey || e.metaKey || e.altKey || !(inside || e.target === document.body) || e.target.matches('input, select')) return;
    if (e.key === ' ' && e.target.matches('button')) return; // presses the button itself
    const keys = { ' ': toggle, k: toggle, m: () => mute.click(), f: () => whole.click(), ArrowLeft: () => jump(-5), ArrowRight: () => jump(5) };
    if (inside) Object.assign(keys, { ArrowUp: () => { video.volume = clamp(video.volume + 0.1, 1); }, ArrowDown: () => { video.volume = clamp(video.volume - 0.1, 1); } });
    if (e.target === seek) Object.assign(keys, { Home: () => { video.currentTime = 0; }, End: () => { video.currentTime = total(); } });
    const action = keys[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!action) return;
    e.preventDefault();
    action();
    wake();
  }, { signal });
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  draw();
  return box;
}

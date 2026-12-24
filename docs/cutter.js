import { keptParts, openForCutting, tidy } from './cut.js';
import { act, bytes, dialog, field, h, toast } from './ui.js';

const STRIP = 64; // height in pixels
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
/** 3725.4 -> 1:02:05.4 */
export function stamp(seconds) {
  const tenths = Math.round(seconds * 10);
  const s = Math.floor(tenths / 10);
  const [hours, minutes] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${hours ? `${hours}:${String(minutes).padStart(2, '0')}` : minutes}:${String(s % 60).padStart(2, '0')}.${tenths % 10}`;
}
/** The other way round, or null. Also takes plain seconds. */
export function parseStamp(text) {
  if (!/^\s*(\d+:){0,2}\d+([.,]\d+)?\s*$/.test(text)) return null;
  return text.trim().replace(',', '.').split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
}

/**
 * The panel under the player where parts of a video are marked for removal. While it is open, playing skips them.
 * source: { size, read }. save(parts, choices) starts the work.
 */
export function openCutter({ player, frames, source, video, accounts, nameOf, save, close, signal }) {
  const duration = (Number.isFinite(player.duration) && player.duration) || video.duration;
  const stop = new AbortController();
  let opening = null;
  const file = () => {
    opening ??= openForCutting(source, { signal: stop.signal });
    opening.catch(() => { opening = null; });
    return opening;
  };
  let cuts = []; // { start, end }

  const film = h('canvas', { 'aria-hidden': 'true' });
  const marks = h('div', { className: 'marks' });
  const needle = h('i', { className: 'needle' });
  const picture = h('div', { className: 'picture' });
  const moment = h('span', { className: 'num' });
  const preview = h('div', { className: 'preview', hidden: true, 'aria-hidden': 'true' }, picture, moment);
  const strip = h('div', { className: 'strip' }, h('div', { className: 'film' }, film), marks, needle, preview);
  const rows = h('div', { className: 'cuts' });
  const summary = h('p', { className: 'num', role: 'status' });
  const add = h('button', { type: 'button', className: 'btn', onclick: act(() => addCut()) }, 'Remove a section');
  const done = h('button', { type: 'button', className: 'btn main', onclick: () => askSave() }, 'Save cut video');
  const panel = h('section', { className: 'cutter', 'aria-label': 'Cut the video' },
    h('h2', {}, 'Cut the video'),
    h('p', { className: 'hint' }, 'Mark what you want to remove, then play the video to check: it skips the marked sections. The end of a section moves to the nearest spot where the picture can start again, so the quality stays exactly the same.'),
    strip, rows, h('div', { className: 'row' }, add, summary),
    h('div', { className: 'row' }, done, h('button', { type: 'button', className: 'btn', onclick: () => leave() }, 'Cancel')));

  /* ---------- the film strip ---------- */
  let drawn = '';
  function drawFilm() {
    const all = frames();
    const width = strip.clientWidth;
    const have = all?.count();
    if (!have || !width || drawn === `${width} ${have}`) return;
    drawn = `${width} ${have}`;
    const ratio = devicePixelRatio || 1;
    Object.assign(film, { width: width * ratio, height: STRIP * ratio });
    const sample = all.near(0);
    const each = STRIP * (sample.width / sample.height);
    const context = film.getContext('2d');
    context.scale(ratio, ratio);
    for (let x = 0; x < width; x += each) {
      context.drawImage(all.near(Math.min(1, (x + each / 2) / width)), x, 0, each, STRIP);
    }
  }
  const watching = setInterval(drawFilm, 700); // the pictures of a video seen for the first time come in one by one
  const resized = new ResizeObserver(drawFilm);
  resized.observe(strip);

  const timeAt = (event) => { const r = strip.getBoundingClientRect(); return clamp((event.clientX - r.left) / r.width, 0, 1) * duration; };
  let shown = null;
  function peek(at) {
    moment.textContent = stamp(at);
    preview.hidden = false;
    const place = () => { const half = preview.offsetWidth / 2; preview.style.left = `${clamp((at / duration) * strip.clientWidth, half, strip.clientWidth - half)}px`; };
    const spot = Math.floor(at / Math.max(1, duration / 300)); // nearby moments share a picture
    if (spot !== shown) frames()?.get(at, duration, (canvas, rough) => { picture.replaceChildren(...(canvas ? [canvas] : [])); picture.classList.toggle('late', rough); place(); });
    shown = spot;
    place();
  }
  const unpeek = () => { preview.hidden = true; shown = null; frames()?.forget(); };

  /* ---------- sections ---------- */
  /** The nearest moment at which the video can go on after a cut. way: 1 or -1 to go to the next or previous one. */
  async function restart(at, start, way = 0) {
    const { keys } = await file();
    if (at >= duration - 0.05 && way >= 0) return duration;
    let { before, after } = await keys(way < 0 ? Math.max(0, at - 0.01) : at + 0.001);
    after ??= duration;
    if (way > 0) return after;
    if (before <= start + 0.05) before = way < 0 ? null : after;
    if (way < 0) return before ?? at;
    return at - before <= after - at ? before : after;
  }
  const settle = () => { cuts = tidy(cuts, duration); draw(); };
  async function change(cut, side, at, way) {
    const was = { ...cut };
    try {
      if (side === 'start') cut.start = clamp(at, 0, duration);
      // The end moves along when the start passes it.
      cut.end = side === 'end' ? await restart(clamp(at, 0, duration), cut.start, way) : cut.end > cut.start + 0.05 ? cut.end : await restart(cut.start + 1, cut.start);
      if (cut.end <= cut.start + 0.05) { Object.assign(cut, was); toast('A section must end after it starts.'); }
    } catch (err) { Object.assign(cut, was); if (!stop.signal.aborted) toast(err.message); }
    settle();
  }
  async function addCut() {
    const length = clamp(duration * 0.05, 2, 60);
    const start = Math.min(player.currentTime, Math.max(0, duration - length));
    if (cuts.some((c) => start >= c.start - 0.05 && start < c.end)) { toast('This spot is already marked. Move the video to another one first.'); return; }
    const cut = { start, end: await restart(start + length, start) };
    cuts.push(cut);
    settle();
  }
  /** Plays from just before a cut, to see how it goes over. */
  const check = (cut) => { player.currentTime = Math.max(0, cut.start - 3); last = player.currentTime; player.play().catch(() => {}); };

  function handle(cut, side) {
    const label = side === 'start' ? 'Start of the section' : 'End of the section';
    const el = h('button', { type: 'button', className: `handle ${side}`, role: 'slider', title: label, 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': Math.floor(duration), 'aria-valuenow': Math.floor(cut[side]), 'aria-valuetext': stamp(cut[side]) });
    let at = null;
    el.addEventListener('pointerdown', (e) => { if (e.button) return; e.stopPropagation(); e.preventDefault(); el.setPointerCapture(e.pointerId); at = cut[side]; peek(at); });
    el.addEventListener('pointermove', (e) => {
      if (at === null) return;
      at = side === 'start' ? Math.min(timeAt(e), duration - 0.1) : Math.max(timeAt(e), 0.1);
      const [from, to] = side === 'start' ? [at, Math.max(at, cut.end)] : [Math.min(at, cut.start), at];
      place(el.parentNode, from, to);
      peek(at);
    });
    const drop = (e) => {
      if (at === null) return;
      const to = at;
      at = null;
      unpeek();
      if (e.type !== 'pointerup') draw(); else change(cut, side, to).then(() => { player.currentTime = side === 'start' ? to : Math.min(cut.end, duration - 0.1); last = player.currentTime; });
    };
    el.addEventListener('pointerup', drop);
    el.addEventListener('pointercancel', drop);
    el.addEventListener('keydown', async (e) => {
      const way = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
      if (!way) return;
      e.preventDefault();
      e.stopPropagation();
      await nudge(cut, side, way);
      marks.children[cuts.indexOf(cut)]?.querySelector(`.${side}`)?.focus();
    });
    return el;
  }
  const nudge = (cut, side, way) => (side === 'start' ? change(cut, 'start', cut.start + way * 0.5) : change(cut, 'end', cut.end, way));
  const place = (el, start, end) => { el.style.left = `${(start / duration) * 100}%`; el.style.width = `${((end - start) / duration) * 100}%`; };

  function draw() {
    marks.replaceChildren(...cuts.map((cut) => { const el = h('div', { className: 'mark' }, handle(cut, 'start'), handle(cut, 'end')); place(el, cut.start, cut.end); return el; }));
    rows.replaceChildren(...cuts.map((cut, i) => {
      const edge = (side, name) => {
        const input = h('input', { className: 'num', value: stamp(cut[side]), 'aria-label': `${name} of section ${i + 1}`, onchange: () => {
          const at = parseStamp(input.value);
          if (at === null) { toast('Write a time like 1:23 or 1:02:03.5.'); input.value = stamp(cut[side]); } else change(cut, side, at);
        } });
        const what = side === 'start' ? 'half a second' : 'to the next possible spot';
        return h('div', { className: 'edge' }, h('span', { className: 'soft' }, name),
          h('button', { type: 'button', className: 'btn small', title: 'Earlier', 'aria-label': `${name} earlier, ${what}`, onclick: act(() => nudge(cut, side, -1)) }, '−'), input,
          h('button', { type: 'button', className: 'btn small', title: 'Later', 'aria-label': `${name} later, ${what}`, onclick: act(() => nudge(cut, side, 1)) }, '+'),
          h('button', { type: 'button', className: 'btn small', title: 'Use the moment the player is at', onclick: act(() => change(cut, side, player.currentTime)) }, 'Set to now'));
      };
      return h('div', { className: 'cut' }, edge('start', 'From'), edge('end', 'To'),
        h('div', { className: 'edge' }, h('button', { type: 'button', className: 'btn small', onclick: () => check(cut) }, 'Play this cut'),
          h('button', { type: 'button', className: 'btn small bad', onclick: () => { cuts = cuts.filter((c) => c !== cut); draw(); } }, 'Undo')));
    }));
    const parts = keptParts(cuts, duration);
    const left = parts.reduce((sum, p) => sum + p.end - p.start, 0);
    summary.textContent = !cuts.length ? '' : left < 0.5 ? 'Nothing would be left.' : `${stamp(duration - left)} removed. ${stamp(left)} stays, about ${bytes(video.size * (left / duration))}.`;
    done.disabled = !cuts.length || left < 0.5;
  }

  /* ---------- playing ---------- */
  let last = player.currentTime;
  let frame;
  const follow = () => {
    const now = player.currentTime;
    needle.style.left = `${(now / duration) * 100}%`;
    // Only when playing runs into a cut. Going there on purpose shows what would be removed.
    const cut = !player.paused && !player.seeking && cuts.find((c) => last < c.start && now >= c.start && now - last < 2 && now < c.end);
    last = now;
    if (cut && cut.end >= duration - 0.1) player.pause();
    else if (cut) { player.currentTime = cut.end; last = cut.end; }
    frame = requestAnimationFrame(follow);
  };
  strip.addEventListener('pointerdown', (e) => { if (!e.button) { player.currentTime = timeAt(e); last = player.currentTime; } });
  strip.addEventListener('pointermove', (e) => { if (e.target.closest('.handle') || e.buttons) return; peek(timeAt(e)); });
  strip.addEventListener('pointerleave', () => { if (!strip.querySelector('.handle:active')) unpeek(); });

  /* ---------- saving ---------- */
  function askSave() {
    const home = accounts.find((a) => video.copies.some((c) => c.accountId === a.id));
    const places = video.copies.map((c) => nameOf(c.accountId)).join(' and ');
    const plain = `${video.title} (cut)`;
    dialog('Save cut video', (shut) => {
      const title = h('input', { name: 'title', value: plain, required: true, maxLength: 300 });
      const what = h('select', { name: 'replace', onchange: () => { if ([plain, video.title].includes(title.value)) title.value = what.value ? video.title : plain; } },
        h('option', { value: '' }, 'Keep it'), h('option', { value: 'yes' }, 'Delete it once the cut video is saved'));
      return h('form', {
        onsubmit: act(async () => {
          const data = new FormData(title.form);
          save(keptParts(cuts, duration), { title: data.get('title').trim(), choice: data.get('to'), replace: Boolean(data.get('replace')) });
          shut();
          leave();
        }),
      },
      h('label', { className: 'field' }, 'Title', title),
      field('Save to', { name: 'to', options: [...accounts.map((a) => h('option', { value: a.id, selected: a.id === home?.id }, a.name)), h('option', { value: 'auto' }, 'Automatic (most free space)')] }),
      h('label', { className: 'field' }, 'The original', what, h('small', {}, `It is in ${places}. If you delete it, that cannot be undone.`)),
      h('p', { className: 'hint' }, 'The parts that stay are downloaded and uploaded again as one video. Keep this tab open until that is done.'),
      h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: shut }, 'Cancel'), h('button', { className: 'btn main' }, 'Save video')));
    });
  }

  function leave() {
    stop.abort();
    cancelAnimationFrame(frame);
    clearInterval(watching);
    resized.disconnect();
    unpeek();
    opening?.then((f) => f.close(), () => {});
    panel.remove();
    close();
  }
  signal.addEventListener('abort', () => leave(), { once: true, signal: stop.signal });
  draw();
  follow();
  requestAnimationFrame(drawFilm);
  // Finds out at once whether this kind of file can be cut.
  file().catch((err) => { if (!stop.signal.aborted) { toast(err.message); leave(); } });
  return panel;
}

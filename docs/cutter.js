import { keptParts, openForCutting, parseStamp, stamp, tidy } from './lib/cut.js';
import { act, bytes, dialog, field, h, toast } from './ui.js';

const STRIP = 64; // height in pixels
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const brief = (seconds) => stamp(Math.round(seconds)).replace(/\.0$/, '');
const HINTS = {
  remove: 'Mark everything you want to remove, as many sections as you like. Play the video to check: it skips them. The end of a section moves to the nearest spot where the picture can start again, so the quality stays exactly the same.',
  keep: 'Mark the sections you want to save, as many as you like. The video itself stays as it is. The start of a section moves back to the nearest spot where the picture can start, so the quality stays exactly the same.',
};
/**
 * The panel under the player where sections of a video are marked, to remove them or to save only them.
 * source: { size, read }. save([{ title, parts }], { choice, replace }) starts the work, for one or more new videos.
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
  let keep = false; // whether the sections are what to save, not what to remove

  const film = h('canvas', { 'aria-hidden': 'true' });
  const gaps = h('div', { className: 'gaps' }); // what is left out when sections are saved
  const marks = h('div', { className: 'marks' });
  const needle = h('i', { className: 'needle' });
  const picture = h('div', { className: 'picture' });
  const moment = h('span', { className: 'num' });
  const preview = h('div', { className: 'preview', hidden: true, 'aria-hidden': 'true' }, picture, moment);
  const strip = h('div', { className: 'strip' }, h('div', { className: 'film' }, film, gaps), marks, needle, preview);
  const rows = h('div', { className: 'cuts' });
  const summary = h('p', { className: 'num', role: 'status' });
  const add = h('button', { type: 'button', className: 'btn', onclick: act(() => addCut()) });
  const done = h('button', { type: 'button', className: 'btn main', onclick: () => askSave() });
  const hint = h('p', { className: 'hint' });
  const modes = [['Remove sections', false], ['Save sections', true]].map(([name, value]) => h('button', { type: 'button', className: 'btn', onclick: act(() => setMode(value)) }, name));
  const panel = h('section', { className: 'cutter', 'aria-label': 'Cut the video' },
    h('h2', {}, 'Cut the video'),
    h('div', { className: 'row', role: 'group', 'aria-label': 'What to do with the marked sections' }, modes), hint, strip, rows, h('div', { className: 'row' }, add, summary),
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
  /** Where a saved section can begin: the complete frame before a moment, or one so close after it that nobody would notice. */
  async function begin(at, way = 0) {
    const { keys } = await file();
    const { before, after } = await keys(way < 0 ? Math.max(0, at - 0.01) : at + 0.001);
    if (after !== null && (way > 0 || (!way && after - at < 0.1))) return after;
    return way > 0 ? at : Math.max(0, before);
  }
  // Sections to save may touch or overlap, because each can become a video of its own.
  const settle = () => { if (keep) cuts.sort((a, b) => a.start - b.start); else cuts = tidy(cuts, duration); draw(); };
  async function setMode(value) {
    if (keep === value) return;
    const moved = [];
    for (const { start, end } of cuts) moved.push(value ? { start: await begin(start), end } : { start, end: await restart(end, start) });
    keep = value;
    until = null;
    cuts = moved;
    settle();
  }
  async function change(cut, side, at, way) {
    const was = { ...cut };
    try {
      if (keep) {
        if (side === 'start') cut.start = await begin(clamp(at, 0, duration), way); else cut.end = clamp(at, 0, duration);
        if (side === 'start' && cut.end <= cut.start + 0.05) cut.end = Math.min(duration, cut.start + usual);
      } else if (side === 'start') cut.start = clamp(at, 0, duration);
      // The end moves along when the start passes it.
      if (!keep) cut.end = side === 'end' ? await restart(clamp(at, 0, duration), cut.start, way) : cut.end > cut.start + 0.05 ? cut.end : await restart(cut.start + 1, cut.start);
      if (cut.end <= cut.start + 0.05) { Object.assign(cut, was); toast('A section must end after it starts.'); }
    } catch (err) { Object.assign(cut, was); if (!stop.signal.aborted) toast(err.message); }
    settle();
  }
  const usual = clamp(duration * 0.05, 2, 60);
  async function addCut() {
    const start = Math.min(player.currentTime, Math.max(0, duration - usual));
    if (cuts.some((c) => start >= c.start - 0.05 && start < c.end)) { toast('This spot is already marked. Move the video to another one first.'); return; }
    cuts.push(keep ? { start: await begin(start), end: Math.min(duration, start + usual) } : { start, end: await restart(start + usual, start) });
    settle();
  }
  /** Plays a section to save, or from just before one to remove, to see how it goes over. */
  const check = (cut) => { player.currentTime = keep ? cut.start : Math.max(0, cut.start - 3); until = keep ? cut.end : null; last = player.currentTime; player.play().catch(() => {}); };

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
      drawGaps(cuts.map((c) => (c === cut ? { start: from, end: to } : c)));
      peek(at);
    });
    const drop = (e) => {
      if (at === null) return;
      const to = at;
      at = null;
      unpeek();
      if (e.type !== 'pointerup') draw(); else change(cut, side, to).then(() => { player.currentTime = side === 'start' ? cut.start : Math.min(cut.end, duration - 0.1); last = player.currentTime; });
    };
    el.addEventListener('pointerup', drop);
    el.addEventListener('pointercancel', drop);
    el.addEventListener('keydown', async (e) => {
      const way = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
      if (!way) return;
      e.preventDefault();
      e.stopPropagation();
      await nudge(cut, side, way);
      marks.children[cuts.findIndex((c) => c.start <= cut.start && c.end >= cut.end)]?.querySelector(`.${side}`)?.focus();
    });
    return el;
  }
  // One side goes anywhere. The other only to complete frames.
  const free = (side) => (side === 'start') !== keep;
  const nudge = (cut, side, way) => (free(side) ? change(cut, side, cut[side] + way * 0.5) : change(cut, side, cut[side], way));
  const place = (el, start, end) => { el.style.left = `${(start / duration) * 100}%`; el.style.width = `${((end - start) / duration) * 100}%`; };

  const drawGaps = (sections) => gaps.replaceChildren(...(keep && sections.length ? keptParts(sections, duration) : []).map(({ start, end }) => { const el = h('div', { className: 'gap' }); place(el, start, end); return el; }));

  function draw() {
    panel.classList.toggle('keep', keep);
    modes.forEach((b, i) => b.setAttribute('aria-pressed', String(Boolean(i) === keep)));
    hint.textContent = HINTS[keep ? 'keep' : 'remove'];
    add.textContent = `${keep ? 'Mark' : 'Remove'} ${cuts.length ? 'another' : 'a'} section`;
    done.textContent = !keep ? 'Save cut video' : cuts.length > 1 ? `Save ${cuts.length} sections` : 'Save section';
    drawGaps(cuts);
    marks.replaceChildren(...cuts.map((cut) => { const el = h('div', { className: 'mark' }, handle(cut, 'start'), handle(cut, 'end')); place(el, cut.start, cut.end); return el; }));
    rows.replaceChildren(...cuts.map((cut, i) => {
      const edge = (side, name) => {
        const input = h('input', { className: 'num', value: stamp(cut[side]), 'aria-label': `${name} of section ${i + 1}`, onchange: () => {
          const at = parseStamp(input.value);
          if (at === null) { toast('Write a time like 1:23 or 1:02:03.5.'); input.value = stamp(cut[side]); } else change(cut, side, at);
        } });
        const what = free(side) ? 'half a second' : 'to the next possible spot';
        return h('div', { className: 'edge' }, h('span', { className: 'soft' }, name),
          h('button', { type: 'button', className: 'btn small', title: 'Earlier', 'aria-label': `${name} earlier, ${what}`, onclick: act(() => nudge(cut, side, -1)) }, '−'), input,
          h('button', { type: 'button', className: 'btn small', title: 'Later', 'aria-label': `${name} later, ${what}`, onclick: act(() => nudge(cut, side, 1)) }, '+'),
          h('button', { type: 'button', className: 'btn small', title: 'Use the moment the player is at', onclick: act(() => change(cut, side, player.currentTime)) }, 'Set to now'));
      };
      return h('div', { className: 'cut' }, edge('start', 'From'), edge('end', 'To'),
        h('div', { className: 'edge' }, h('button', { type: 'button', className: 'btn small', onclick: () => check(cut) }, keep ? 'Play this section' : 'Play this cut'),
          h('button', { type: 'button', className: 'btn small bad', onclick: () => { cuts = cuts.filter((c) => c !== cut); until = null; draw(); } }, 'Undo')));
    }));
    if (keep) {
      const all = cuts.reduce((sum, c) => sum + c.end - c.start, 0);
      summary.textContent = !cuts.length ? '' : `${cuts.length === 1 ? '1 section' : `${cuts.length} sections`}, ${stamp(all)}${cuts.length > 1 ? ' together' : ''}, about ${bytes(video.size * (all / duration))}.`;
      done.disabled = !cuts.length;
      return;
    }
    const parts = keptParts(cuts, duration);
    const left = parts.reduce((sum, p) => sum + p.end - p.start, 0);
    summary.textContent = !cuts.length ? '' : left < 0.5 ? 'Nothing would be left.' : `${stamp(duration - left)} removed. ${stamp(left)} stays, about ${bytes(video.size * (left / duration))}.`;
    done.disabled = !cuts.length || left < 0.5;
  }

  /* ---------- playing ---------- */
  let last = player.currentTime;
  let until = null; // where a section that is being played ends
  let frame;
  const follow = () => {
    const now = player.currentTime;
    needle.style.left = `${(now / duration) * 100}%`;
    // Only when playing runs into a cut. Going there on purpose shows what would be removed.
    const cut = !keep && !player.paused && !player.seeking && cuts.find((c) => last < c.start && now >= c.start && now - last < 2 && now < c.end);
    if (until !== null && !player.seeking) {
      if (now < last - 0.5 || now > last + 2) until = null; // moved elsewhere
      else if (now >= until) { until = null; player.pause(); }
    }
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
    const named = (c, base = video.title) => `${base} (${brief(c.start)} to ${brief(c.end)})`;
    const several = keep && cuts.length > 1;
    const plain = several ? video.title : keep ? named(cuts[0]) : `${video.title} (cut)`;
    dialog(several ? `Save ${cuts.length} sections` : keep ? 'Save section' : 'Save cut video', (shut) => {
      const title = h('input', { name: 'title', value: plain, required: true, maxLength: 300 });
      const what = h('select', { name: 'replace', onchange: () => { if (!keep && [plain, video.title].includes(title.value)) title.value = what.value ? video.title : plain; } },
        h('option', { value: '' }, 'Keep it'), h('option', { value: 'yes' }, several ? 'Delete it once every section is saved' : `Delete it once the ${keep ? 'section' : 'cut video'} is saved`));
      const example = h('small', {});
      const explain = () => { example.textContent = how.value ? '' : `Each gets its times added, like “${named(cuts[0], title.value.trim() || video.title)}”.`; };
      const how = several && h('select', { name: 'how', onchange: () => { if ([plain, `${plain} (cut)`].includes(title.value)) title.value = how.value ? `${plain} (cut)` : plain; explain(); } },
        h('option', { value: '' }, 'A separate video for each section'), h('option', { value: 'one' }, 'One video with all of them, in order'));
      if (several) { title.addEventListener('input', explain); explain(); }
      return h('form', {
        onsubmit: act(async () => {
          const data = new FormData(title.form);
          const name = data.get('title').trim();
          const videos = several && !data.get('how') ? cuts.map((c) => ({ title: named(c, name), parts: [c] })) : [{ title: name, parts: keep ? tidy(cuts, duration) : keptParts(cuts, duration) }];
          save(videos, { choice: data.get('to'), replace: Boolean(data.get('replace')) });
          shut();
          leave();
        }),
      },
      several && h('label', { className: 'field' }, 'Save as', how),
      h('label', { className: 'field' }, 'Title', title, several && example),
      field('Save to', { name: 'to', options: [...accounts.map((a) => h('option', { value: a.id, selected: a.id === home?.id }, a.name)), h('option', { value: 'auto' }, 'Automatic (most free space)')] }),
      h('label', { className: 'field' }, 'The original', what, h('small', {}, `It is in ${places}. If you delete it, that cannot be undone.`)),
      h('p', { className: 'hint' }, `${keep ? 'What you marked is' : 'The parts that stay are'} downloaded and uploaded again. Keep this tab open until that is done.`),
      h('div', { className: 'row end' }, h('button', { type: 'button', className: 'btn', onclick: shut }, 'Cancel'), h('button', { className: 'btn main' }, several ? 'Save sections' : 'Save video')));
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

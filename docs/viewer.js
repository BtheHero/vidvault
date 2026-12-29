import { IMAGE_MIME } from './lib/image.js';
import { driverFor } from './lib/storage/index.js';
import { thumbUrl } from './lib/thumbs.js';
import { h } from './ui.js';

const KEEP = 6; // whole images kept in memory
const memory = new Map(); // image id -> promise of an object URL

function load(accounts, image) {
  if (!memory.has(image.id)) {
    const src = (async () => {
      let failure = new Error('its storage is not connected');
      for (const copy of image.copies) {
        const account = accounts.find((a) => a.id === copy.accountId);
        if (!account) continue;
        try { return URL.createObjectURL(new Blob([await driverFor(account).read(copy.file)], { type: IMAGE_MIME[image.ext] })); } catch (err) { failure = err; }
      }
      throw failure;
    })();
    src.catch(() => memory.delete(image.id));
    memory.set(image.id, src);
    while (memory.size > KEEP) {
      const [id, old] = memory.entries().next().value;
      memory.delete(id);
      old.then((url) => URL.revokeObjectURL(url), () => {});
    }
  }
  return memory.get(image.id);
}

/** Shows an image, with ways to the ones around it. go(step) opens another one; near: { before, after }, the images there. */
export function showImage(image, { accounts, signal, say, go, near }) {
  const picture = h('img', { alt: image.title, draggable: false, width: image.width, height: image.height });
  // The page keeps its main element from one image to the next, so full screen lasts as well.
  const full = () => { const main = box.closest('main'); if (document.fullscreenElement) document.exitFullscreen(); else main.requestFullscreen?.().catch(() => {}); };
  const step = (by, className, label, text) => h('button', { type: 'button', className, title: label, 'aria-label': label, onclick: () => go(by) }, text);
  const box = h('div', { className: 'viewer' },
    h('button', { type: 'button', className: 'whole', title: 'Full screen', 'aria-label': 'Full screen', onclick: full }, picture),
    near.before && step(-1, 'step back', 'Previous image', '‹'), near.after && step(1, 'step next', 'Next image', '›'));

  let done = false;
  thumbUrl(accounts, image).then((src) => { if (src && !done) picture.src = src; });
  const slow = setTimeout(() => say('Loading the image…'), 1200);
  signal.addEventListener('abort', () => clearTimeout(slow), { once: true });
  load(accounts, image).then(async (src) => {
    const whole = new Image();
    whole.src = src;
    await whole.decode().catch(() => { throw new Error('this browser cannot show this kind of image. You can still download it'); });
    done = true;
    if (signal.aborted) return;
    picture.src = src;
    say('');
    if (near.after) load(accounts, near.after).catch(() => {}); // most people go on to the next one
  }).catch((err) => { if (!signal.aborted) say(`The image could not be opened: ${err.message}.`); }).finally(() => clearTimeout(slow));

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]') || e.target.matches('input, select, textarea')) return;
    const act = { ArrowLeft: () => go(-1), ArrowRight: () => go(1), f: full }[e.key];
    if (act) { e.preventDefault(); act(); }
  }, { signal });
  return box;
}

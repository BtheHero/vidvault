/** Builds DOM nodes. Text always goes in as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'color') el.style.setProperty('--c', value);
    else if (key in el && !['list', 'form'].includes(key) && !key.startsWith('aria')) el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export async function api(method, url, body) {
  const res = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') { dispatchEvent(new Event('signed-out')); }
  if (!res.ok) throw Object.assign(new Error(data.error || `The server answered with an error (${res.status}).`), { status: res.status });
  return data;
}

export function toast(message) {
  const el = h('div', { className: 'toast' }, message);
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), 5000);
}

/** Runs an action from a button: disables it meanwhile and shows any error. */
export const act = (fn) => async (event) => {
  event.preventDefault();
  const button = event.submitter ?? event.currentTarget;
  button.disabled = true;
  try { await fn(event); } catch (err) { toast(err.message); } finally { button.disabled = false; }
};

export function dialog(title, build) {
  const el = h('dialog', { onclose: () => el.remove(), onclick: (e) => { if (e.target === el) el.close(); } });
  const close = () => el.close();
  el.append(h('div', { className: 'stack' }, h('h2', {}, title), build(close)));
  document.body.append(el);
  el.showModal();
  return close;
}

export function confirmDialog(title, text, action, run) {
  dialog(title, (close) => h('form', { onsubmit: act(async () => { await run(); close(); }) },
    h('p', {}, text),
    h('div', { className: 'row end' },
      h('button', { type: 'button', className: 'btn', onclick: close }, 'Cancel'),
      h('button', { className: 'btn bad' }, action))));
}

export const field = (label, props, hint) => h('label', { className: 'field' }, label, h(props.options ? 'select' : 'input', { ...props, options: undefined }, props.options ?? []), hint && h('small', {}, hint));

export function bytes(n) {
  if (n === null || n === undefined) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i > 1 && n < 10 ? 1 : 0)} ${units[i]}`;
}
export function clock(seconds) {
  if (!seconds) return '';
  const s = Math.round(seconds);
  const parts = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
  return (parts[0] ? parts : parts.slice(1)).map((p, i) => (i ? String(p).padStart(2, '0') : p)).join(':');
}
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function ago(time) {
  const seconds = (time - Date.now()) / 1000;
  for (const [unit, size] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

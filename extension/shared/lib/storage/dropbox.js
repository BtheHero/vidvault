import endpoints from '../endpoints.js';
import { base64url, robustFetch } from '../util.js';

const CHUNK = 16 * 1024 * 1024; // Dropbox takes up to 150 MB at once
const SCOPE = 'account_info.read files.metadata.read files.content.read files.content.write';
const LINK_LIFE = 3 * 3600 * 1000; // links work for four hours

/** Starts sign-in. The verifier must be kept until Dropbox sends the person back. */
export async function authUrl({ clientId, redirectUri, state }) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const url = `${endpoints.dropboxAuth}?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, token_access_type: 'offline',
    code_challenge: challenge, code_challenge_method: 'S256', state,
  })}`;
  return { url, verifier };
}

// No secret is needed: the verifier shows that whoever finishes signing in is who started it.
async function tokenRequest(params) {
  const res = await robustFetch(`${endpoints.dropboxApi}/oauth2/token`, { method: 'POST', body: new URLSearchParams(params) });
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  if (body.error === 'invalid_grant') throw new Error('Dropbox sign-in has expired or was revoked. Reconnect this account.');
  if (/^invalid_client/.test(body.error)) throw new Error('Dropbox did not accept the app key.');
  throw new Error(`Dropbox sign-in failed: ${body.error_description || body.error || res.status}`);
}

export async function exchangeCode({ clientId, redirectUri, code, verifier }) {
  const body = await tokenRequest({ client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier, grant_type: 'authorization_code' });
  if (!body.refresh_token) throw new Error('Dropbox did not return a lasting sign-in. Try connecting again.');
  return { clientId, refreshToken: body.refresh_token };
}

/** Headers may only hold ASCII. */
const headerJson = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function explain(summary, status) {
  if (/insufficient_space/.test(summary)) return 'Dropbox is full.';
  if (/missing_scope/.test(summary)) return 'The Dropbox app lacks a permission. Tick the four permissions in its settings, press Submit, then press Reconnect here.';
  if (/not_found/.test(summary)) return 'The file is no longer in Dropbox.';
  return `Dropbox: ${summary.replace(/\/?\.*$/, '') || status}`;
}

/** The app has a folder of its own in Dropbox (Apps/<name>) and sees nothing outside it. */
export function createDropbox(config) {
  let access = null;
  let pendingToken = null;
  function token() {
    if (access && access.expires > Date.now() + 60_000) return access.value;
    pendingToken ??= tokenRequest({ client_id: config.clientId, refresh_token: config.refreshToken, grant_type: 'refresh_token' }).then((body) => {
      access = { value: body.access_token, expires: Date.now() + body.expires_in * 1000 };
      return access.value;
    }).finally(() => { pendingToken = null; });
    return pendingToken;
  }

  async function call(url, { headers, ...options }, retry) {
    for (let attempt = 0; ; attempt++) {
      const res = await robustFetch(url, { ...options, method: 'POST', headers: { ...headers, Authorization: `Bearer ${await token()}` } }, retry);
      if (res.ok) return res;
      const text = await res.text();
      let body = {};
      try { body = JSON.parse(text); } catch { /* not JSON */ }
      const summary = body.error_summary ?? '';
      if (res.status === 401 && attempt === 0 && !/missing_scope/.test(summary)) { access = null; continue; }
      throw Object.assign(new Error(explain(summary, res.status)), { status: res.status, summary, detail: body.error });
    }
  }
  const ask = async (path, args) => (await call(`${endpoints.dropboxApi}/2/${path}`, args ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) } : {})).json();
  const send = (path, args, body, { signal, onUpload } = {}) => call(`${endpoints.dropboxContent}/2/${path}`, { headers: { 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': headerJson(args) }, body, signal, onUpload }, { tries: 6 });

  /*
   * Browsers ask Dropbox for permission before reading a part of a file, and it does not always give that. Temporary
   * links are read without asking, so the driver changes over to those when the first way does not work.
   */
  let way = null; // null: not known yet, 'api' or 'link'
  const links = new Map(); // file id -> { link, until }
  function linkTo(id) {
    if (!(links.get(id)?.until > Date.now())) {
      const link = ask('files/get_temporary_link', { path: id }).then((r) => r.link);
      link.catch(() => links.delete(id));
      links.set(id, { link, until: Date.now() + LINK_LIFE });
    }
    return links.get(id).link;
  }
  async function readPart(id, start, end, signal) {
    const Range = `bytes=${start}-${end}`;
    if (way !== 'link') {
      try {
        const res = await call(`${endpoints.dropboxContent}/2/files/download`, { headers: { Range, 'Dropbox-API-Arg': headerJson({ path: id }) }, signal }, { tries: way ? 4 : 1 });
        if (res.status === 206) { way = 'api'; return res; }
        res.body?.cancel().catch(() => {});
      } catch (err) {
        if (signal?.aborted || err.status || way) throw err;
      }
      way = 'link';
    }
    for (let attempt = 0; ; attempt++) {
      const res = await robustFetch(await linkTo(id), { headers: { Range }, signal });
      if (res.status === 206) return res;
      res.body?.cancel().catch(() => {});
      links.delete(id); // it may have run out
      if (attempt || res.ok) throw new Error(`Dropbox could not send this part of the file (${res.status}).`);
    }
  }

  return {
    async quota() {
      const { used, allocation: a } = await ask('users/get_space_usage');
      const total = a.user_within_team_space_allocated || a.allocated || null;
      const taken = a.user_within_team_space_allocated ? used : a.used ?? used; // a team shares its space
      return { total, free: total === null ? null : Math.max(0, total - taken) };
    },
    async list() {
      const files = [];
      let page = await ask('files/list_folder', { path: '', limit: 2000 });
      for (;;) {
        files.push(...page.entries.filter((e) => e['.tag'] === 'file').map((e) => ({ id: e.id, name: e.name, size: e.size })));
        if (!page.has_more) return files;
        page = await ask('files/list_folder/continue', { cursor: page.cursor });
      }
    },
    async put(name, blob, { onProgress = () => {}, signal } = {}) {
      // Dropbox does not take every emoji in a name. The full title is in the index.
      const commit = { path: `/${name.replace(/[\u{10000}-\u{10ffff}\ufe0f\u200d]/gu, '')}`, mode: 'overwrite', mute: true };
      const follow = (offset) => ({ signal, onUpload: (sent) => onProgress(Math.min(1, (offset + sent) / blob.size)) });
      let done;
      if (blob.size <= CHUNK) done = await send('files/upload', commit, blob, follow(0));
      else {
        const { session_id } = await (await send('files/upload_session/start', {}, blob.slice(0, CHUNK), follow(0))).json();
        let offset = CHUNK;
        while (offset < blob.size) {
          const end = Math.min(offset + CHUNK, blob.size);
          try {
            await send('files/upload_session/append_v2', { cursor: { session_id, offset } }, blob.slice(offset, end), follow(offset));
            offset = end;
          } catch (err) {
            // A piece can arrive although its answer got lost. Dropbox then says where to go on.
            const correct = err.detail?.correct_offset;
            if (!(correct > offset)) throw err;
            offset = correct;
          }
        }
        done = await send('files/upload_session/finish', { cursor: { session_id, offset }, commit }, new Blob([]), { signal });
      }
      onProgress(1);
      return (await done.json()).id;
    },
    async read(id, { start, end, signal } = {}) {
      const res = end === undefined ? await call(`${endpoints.dropboxContent}/2/files/download`, { headers: { 'Dropbox-API-Arg': headerJson({ path: id }) }, signal }) : await readPart(id, start, end, signal);
      return new Uint8Array(await res.arrayBuffer());
    },
    async remove(id) {
      try { await ask('files/delete_v2', { path: id }); } catch (err) { if (!/not_found/.test(err.summary)) throw err; }
    },
    /** Writes and deletes a small file, so a missing permission shows up while connecting. */
    async check() { await this.remove(await this.put('.check', new Blob(['ok']))); },
  };
}

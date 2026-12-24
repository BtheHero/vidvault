import endpoints from '../endpoints.js';
import { base64url, robustFetch } from '../util.js';

const CHUNK = 16 * 1024 * 1024; // Drive wants multiples of 256 KiB
const FOLDER_MIME = 'application/vnd.google-apps.folder';
// drive.file only exposes files this app created, never the rest of the person's Drive.
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

/** Starts sign-in. The verifier must be kept until Google sends the person back. */
export async function authUrl({ clientId, redirectUri, state }) {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const url = `${endpoints.googleAuth}?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
    code_challenge: challenge, code_challenge_method: 'S256', state,
  })}`;
  return { url, verifier };
}

async function tokenRequest(params) {
  const res = await robustFetch(endpoints.googleToken, { method: 'POST', body: new URLSearchParams(params) });
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  if (body.error === 'invalid_grant') throw new Error('Google sign-in has expired or was revoked. Reconnect this account.');
  if (body.error === 'invalid_client') throw new Error('Google did not accept the client ID and secret.');
  throw new Error(`Google sign-in failed: ${body.error_description || body.error || res.status}`);
}

export async function exchangeCode({ clientId, clientSecret, redirectUri, code, verifier }) {
  const body = await tokenRequest({
    client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code, code_verifier: verifier, grant_type: 'authorization_code',
  });
  if (!body.refresh_token) throw new Error('Google did not return a lasting sign-in. Remove the app from your Google account permissions and try again.');
  return { clientId, clientSecret, refreshToken: body.refresh_token };
}

export function createGdrive(config) {
  let access = null;
  let pendingToken = null;
  let folderPromise = null;

  function token() {
    if (access && access.expires > Date.now() + 60_000) return access.value;
    pendingToken ??= tokenRequest({
      client_id: config.clientId, client_secret: config.clientSecret, refresh_token: config.refreshToken, grant_type: 'refresh_token',
    }).then((body) => {
      access = { value: body.access_token, expires: Date.now() + body.expires_in * 1000 };
      return access.value;
    }).finally(() => { pendingToken = null; });
    return pendingToken;
  }

  async function api(path, options = {}, allow = []) {
    const url = path.startsWith('http') ? path : endpoints.googleApi + path;
    for (let attempt = 0; ; attempt++) {
      const res = await robustFetch(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${await token()}` } });
      if (res.ok || allow.includes(res.status)) return res;
      if (res.status === 401 && attempt === 0) { access = null; continue; }
      const text = await res.text();
      let message = '';
      try { message = JSON.parse(text).error.message; } catch { /* not JSON */ }
      throw Object.assign(new Error(`Google Drive: ${message || res.status}`), { status: res.status });
    }
  }
  const search = async (q, fields) => {
    const files = [];
    let pageToken = '';
    do {
      const body = await (await api(`/drive/v3/files?${new URLSearchParams({ q, fields: `nextPageToken,files(${fields})`, pageSize: '1000', orderBy: 'createdTime', ...(pageToken && { pageToken }) })}`)).json();
      files.push(...body.files);
      pageToken = body.nextPageToken;
    } while (pageToken);
    return files;
  };

  function folder() {
    folderPromise ??= (async () => {
      const [found] = await search(`name = 'VidVault' and mimeType = '${FOLDER_MIME}' and trashed = false`, 'id');
      if (found) return found.id;
      const res = await api('/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'VidVault', mimeType: FOLDER_MIME }) });
      return (await res.json()).id;
    })().catch((err) => { folderPromise = null; throw err; });
    return folderPromise;
  }

  return {
    async quota() {
      const { storageQuota: q } = await (await api('/drive/v3/about?fields=storageQuota')).json();
      const total = q.limit ? Number(q.limit) : null; // some Workspace plans have no limit
      return { total, free: total === null ? null : Math.max(0, total - Number(q.usage)) };
    },
    async list() {
      return (await search(`'${await folder()}' in parents and trashed = false`, 'id,name,size')).map((f) => ({ id: f.id, name: f.name, size: Number(f.size ?? 0) }));
    },
    async put(name, blob, { mime = blob.type, onProgress = () => {}, signal, replace } = {}) {
      const start = await api(`/upload/drive/v3/files${replace ? `/${replace}` : ''}?uploadType=resumable&fields=id`, {
        method: replace ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(blob.size) },
        body: JSON.stringify(replace ? {} : { name, parents: [await folder()] }),
        signal,
      });
      const session = start.headers.get('location');
      for (let offset = 0; ;) {
        const end = Math.min(offset + CHUNK, blob.size);
        const res = await api(session, { method: 'PUT', headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${blob.size}` }, body: blob.slice(offset, end), signal, onUpload: (sent) => onProgress(Math.min(1, (offset + sent) / blob.size)) }, [308]);
        if (res.status !== 308) {
          onProgress(1);
          return (await res.json()).id;
        }
        // Says how much Drive kept. Browsers may hide this header, and then the whole piece was kept.
        const range = res.headers.get('range');
        offset = range ? Number(range.split('-')[1]) + 1 : end;
        onProgress(offset / blob.size);
      }
    },
    async read(id, { start, end, signal } = {}) {
      const res = await api(`/drive/v3/files/${id}?alt=media`, { headers: end === undefined ? {} : { Range: `bytes=${start}-${end}` }, signal });
      return new Uint8Array(await res.arrayBuffer());
    },
    async remove(id) {
      await api(`/drive/v3/files/${id}`, { method: 'DELETE' }, [404]);
    },
  };
}

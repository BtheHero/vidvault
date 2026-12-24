import fs from 'node:fs';
import { Readable } from 'node:stream';

const CHUNK = 32 * 1024 * 1024; // Drive wants multiples of 256 KiB
const FOLDER = 'VidVault';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

// drive.file only exposes files this app created, never the rest of the person's Drive.
export const GDRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

const endpoints = () => ({
  auth: process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
  token: process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
  api: process.env.GOOGLE_API_URL || 'https://www.googleapis.com',
});

export function gdriveAuthUrl({ clientId, redirectUri, state }) {
  return `${endpoints().auth}?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GDRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent', // always return a refresh token
    state,
  })}`;
}

async function tokenRequest(params) {
  const res = await fetch(endpoints().token, { method: 'POST', body: new URLSearchParams(params) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (body.error === 'invalid_grant') throw new Error('Google sign-in has expired or was revoked. Reconnect this account.');
    throw new Error(`Google sign-in failed: ${body.error_description || body.error || res.status}`);
  }
  return body;
}

export async function gdriveExchangeCode({ clientId, clientSecret, code, redirectUri }) {
  const body = await tokenRequest({
    client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, grant_type: 'authorization_code',
  });
  if (!body.refresh_token) throw new Error('Google did not return a refresh token. Remove the app from your Google account permissions and try again.');
  return { clientId, clientSecret, refreshToken: body.refresh_token };
}

export function createGdrive(config, { saveConfig }) {
  let access = null;
  let pendingToken = null;
  let folderPromise = null;

  async function token() {
    if (access && access.expires > Date.now() + 60_000) return access.value;
    pendingToken ??= tokenRequest({
      client_id: config.clientId, client_secret: config.clientSecret, refresh_token: config.refreshToken, grant_type: 'refresh_token',
    }).then((body) => {
      access = { value: body.access_token, expires: Date.now() + body.expires_in * 1000 };
      return access.value;
    }).finally(() => { pendingToken = null; });
    return pendingToken;
  }

  async function api(url, options = {}, { allow = [] } = {}) {
    const target = url.startsWith('http') ? url : endpoints().api + url;
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(target, { ...options, headers: { ...options.headers, Authorization: `Bearer ${await token()}` } });
      } catch (err) {
        if (options.signal?.aborted || attempt >= 4) throw err;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      if (res.ok || allow.includes(res.status)) return res;
      const text = await res.text();
      if (res.status === 401 && attempt === 0) { access = null; continue; }
      const retryable = res.status === 429 || res.status >= 500 || /rateLimitExceeded|userRateLimitExceeded/.test(text);
      if (retryable && attempt < 4) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      let message = text;
      try { message = JSON.parse(text).error.message; } catch { /* not JSON */ }
      throw Object.assign(new Error(`Google Drive: ${message || res.status}`), { status: res.status });
    }
  }

  function folder() {
    folderPromise ??= (async () => {
      if (config.folderId) {
        const res = await api(`/drive/v3/files/${config.folderId}?fields=id,trashed`, {}, { allow: [404] });
        if (res.ok && !(await res.json()).trashed) return config.folderId;
      }
      const res = await api('/drive/v3/files?fields=id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: FOLDER, mimeType: FOLDER_MIME }),
      });
      config.folderId = (await res.json()).id;
      saveConfig(config);
      return config.folderId;
    })().catch((err) => { folderPromise = null; throw err; });
    return folderPromise;
  }

  return {
    async check() {
      await api('/drive/v3/about?fields=user');
    },
    async quota() {
      const { storageQuota: q } = await (await api('/drive/v3/about?fields=storageQuota')).json();
      const total = q.limit ? Number(q.limit) : null; // some Workspace plans have no limit
      return { total, free: total === null ? null : Math.max(0, total - Number(q.usage)) };
    },
    async put({ filePath, name, size, mime, onProgress, signal }) {
      const start = await api('/upload/drive/v3/files?uploadType=resumable&fields=id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(size) },
        body: JSON.stringify({ name, parents: [await folder()] }),
        signal,
      });
      const session = start.headers.get('location');
      const file = await fs.promises.open(filePath);
      try {
        let offset = 0;
        for (;;) {
          const chunk = Buffer.alloc(Math.min(CHUNK, size - offset));
          await file.read(chunk, 0, chunk.length, offset);
          const res = await api(session, {
            method: 'PUT',
            headers: { 'Content-Range': `bytes ${offset}-${offset + chunk.length - 1}/${size}` },
            body: chunk,
            signal,
          }, { allow: [308] });
          if (res.status !== 308) {
            onProgress(size);
            return (await res.json()).id;
          }
          // Drive says how much it actually kept.
          const range = res.headers.get('range');
          offset = range ? Number(range.split('-')[1]) + 1 : 0;
          onProgress(offset);
        }
      } finally {
        await file.close();
      }
    },
    async open(remoteId, { start, end, signal }) {
      const res = await api(`/drive/v3/files/${remoteId}?alt=media`, { headers: { Range: `bytes=${start}-${end}` }, signal });
      return Readable.fromWeb(res.body);
    },
    async remove(remoteId) {
      await api(`/drive/v3/files/${remoteId}`, { method: 'DELETE' }, { allow: [404] });
    },
  };
}

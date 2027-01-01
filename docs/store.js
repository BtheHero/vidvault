import { lookInto, mergeAccounts } from './lib/library.js';
import { TYPE_NAMES, driverFor, testAccount } from './lib/storage/index.js';
import * as dropbox from './lib/storage/dropbox.js';
import * as google from './lib/storage/gdrive.js';
import { megaLogin } from './lib/storage/mega.js';
import { base64url, fromBase64url, randomId } from './lib/util.js';

/* Accounts and their keys are kept in this browser only. The extension reads the same entry. */
const ACCOUNTS = 'vidvault.accounts';
const SNAPSHOT = 'vidvault.snapshot';
const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };

export const library = { accounts: read(ACCOUNTS, []), videos: read(SNAPSHOT, []), problems: new Map(), others: new Map(), loaded: false }; // others: account id -> files it does not show;
export const redirectUri = () => location.origin + location.pathname;

function saveAccounts(accounts) {
  library.accounts = accounts;
  localStorage.setItem(ACCOUNTS, JSON.stringify(accounts));
  dispatchEvent(new Event('vidvault:accounts'));
}
const reread = () => { library.accounts = read(ACCOUNTS, []); loadLibrary(); };
addEventListener('storage', (e) => { if (e.key === ACCOUNTS) reread(); });
addEventListener('vidvault:restored', reread); // the extension put back what the browser had cleared

let loading = null;
/** Reads every account again. An account that cannot be reached keeps showing what was last seen in it. */
export function loadLibrary() {
  loading ??= (async () => {
    // Storage that is connected while the rest is still being read gets its turn too.
    let done;
    do { done = library.accounts; await readAll(); } while (library.accounts !== done);
    library.loaded = true;
  })().finally(() => { loading = null; dispatchEvent(new Event('vidvault:library')); });
  return loading;
}
async function readAll() {
  const accounts = library.accounts;
  const before = library.videos;
  const perAccount = await Promise.all(accounts.map(async (account) => {
    try {
      const { videos, others } = await lookInto(account);
      library.problems.delete(account.id);
      library.others.set(account.id, others);
      return { account, videos };
    } catch (err) {
      library.problems.set(account.id, err.message);
      return { account, videos: before.flatMap((v) => v.copies.filter((c) => c.accountId === account.id).map((c) => ({ ...v, ...c }))) };
    }
  }));
  library.videos = mergeAccounts(perAccount);
  try { localStorage.setItem(SNAPSHOT, JSON.stringify(library.videos)); } catch { localStorage.removeItem(SNAPSHOT); }
}

export const copiesIn = (accountId) => library.videos.filter((v) => v.copies.some((c) => c.accountId === accountId));

/* ---------- connecting ---------- */

async function keep({ type, name, limitBytes, config, reconnect }) {
  const account = { id: reconnect ?? randomId(), type, name: name || TYPE_NAMES[type], limitBytes: limitBytes ?? null, config };
  await testAccount(account);
  const old = library.accounts.find((a) => a.id === reconnect);
  saveAccounts(old ? library.accounts.map((a) => (a === old ? { ...a, config } : a)) : [...library.accounts, account]);
}
const PENDING = 'vidvault.signin';
const SIGN_IN = { gdrive: google, dropbox }; // services that ask on a page of their own

/** Returns an address to visit for Google and Dropbox, and nothing for the others, which are connected at once. */
export async function connect(type, { name, limitBytes, reconnect, ...values }) {
  if (SIGN_IN[type]) {
    const state = randomId(24);
    const { url, verifier } = await SIGN_IN[type].authUrl({ clientId: values.clientId.trim(), redirectUri: redirectUri(), state });
    sessionStorage.setItem(PENDING, JSON.stringify({ type, state, verifier, name, limitBytes, reconnect, clientId: values.clientId.trim(), clientSecret: values.clientSecret?.trim() }));
    return url;
  }
  if (type === 's3' && values.endpoint && !/^(https:|http:\/\/(localhost|127\.0\.0\.1)[:/])/.test(`${values.endpoint}/`)) throw new Error('The endpoint must start with https://');
  await keep({ type, name, limitBytes, reconnect, config: type === 'mega' ? await megaLogin(values) : values });
  await loadLibrary();
  return null;
}

/** Finishes signing in when Google or Dropbox sends the person back. Returns a message, or null if this is an ordinary visit. */
export async function finishSignIn() {
  const params = new URLSearchParams(location.search);
  if (!params.has('state')) return null;
  history.replaceState(null, '', `${location.pathname}#/storage`);
  const pending = JSON.parse(sessionStorage.getItem(PENDING));
  sessionStorage.removeItem(PENDING);
  if (params.get('error')) return 'Sign-in was cancelled.';
  if (!pending || pending.state !== params.get('state')) return 'That sign-in was started somewhere else. Try connecting again.';
  try {
    const config = await SIGN_IN[pending.type].exchangeCode({ ...pending, redirectUri: redirectUri(), code: params.get('code') });
    await keep({ type: pending.type, name: pending.name, limitBytes: pending.limitBytes, reconnect: pending.reconnect, config });
    return `${TYPE_NAMES[pending.type]} connected.`;
  } catch (err) { return err.message; }
}

export const editAccount = (id, change) => saveAccounts(library.accounts.map((a) => (a.id === id ? { ...a, ...change } : a)));
export const disconnect = (id) => { saveAccounts(library.accounts.filter((a) => a.id !== id)); return loadLibrary(); };
export const quota = (account) => driverFor(account).quota();

/* ---------- moving to another device ---------- */

async function keyFrom(passphrase, salt) {
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600_000 }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function exportAccounts(passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFrom(passphrase, salt), new TextEncoder().encode(JSON.stringify(library.accounts)));
  return `vv1.${base64url(salt)}.${base64url(iv)}.${base64url(data)}`;
}
export async function importAccounts(code, passphrase) {
  let accounts;
  try {
    const [version, ...parts] = code.replace(/\s+/g, '').split('.');
    if (version !== 'vv1') throw new Error();
    const [salt, iv, data] = parts.map(fromBase64url);
    accounts = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await keyFrom(passphrase, salt), data)));
  } catch { throw new Error('The code or passphrase is not right.'); }
  saveAccounts([...library.accounts.filter((a) => !accounts.some((b) => b.id === a.id)), ...accounts]);
  await loadLibrary();
}

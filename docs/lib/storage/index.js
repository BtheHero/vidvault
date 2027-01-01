import { createDropbox } from './dropbox.js';
import { createGdrive } from './gdrive.js';
import { createMega } from './mega.js';
import { createS3 } from './s3.js';

/*
 * A driver is an object with:
 *   quota() -> { total, free }                      bytes, null when unknown
 *   list() -> [{ id, name, size, at, outside }]     files in the VidVault folder; at: when they were added, in ms, if known.
 *                                                   outside: true for files elsewhere in the account, when the service can see them
 *   put(name, blob, { mime, onProgress, signal, replace }) -> id    replace: id of the version to overwrite
 *   read(id, { start, end, signal }) -> Uint8Array  end is inclusive; the whole file without a range
 *   remove(id)                                      must succeed if already gone; what VidVault did not store goes to the service's bin, if it has one
 *   url(id, { filename }) -> address                optional, when players can fetch the file themselves
 *   check()                                         optional, extra test while connecting
 * To add a service, write one of these and register it here.
 */
const DRIVERS = { gdrive: createGdrive, dropbox: createDropbox, mega: createMega, s3: createS3 };
export const TYPE_NAMES = { gdrive: 'Google Drive', dropbox: 'Dropbox', mega: 'MEGA', s3: 'S3-compatible' };

const live = new Map();
export function driverFor(account) {
  const key = JSON.stringify(account.config);
  if (live.get(account.id)?.key !== key) live.set(account.id, { key, driver: DRIVERS[account.type](account.config) });
  return live.get(account.id).driver;
}

export async function testAccount(account) {
  const driver = DRIVERS[account.type](account.config);
  await driver.list();
  await driver.quota();
  await driver.check?.();
}

/** Accounts to try for a new file, best first. */
export async function rankAccounts(accounts, choice, size, usage = () => 0) {
  if (choice && choice !== 'auto') {
    const one = accounts.find((a) => a.id === choice);
    if (!one) throw new Error('That storage is no longer connected.');
    return [one];
  }
  const rated = await Promise.all(accounts.map(async (account) => {
    try {
      let { free } = await driverFor(account).quota();
      if (account.limitBytes) {
        const room = Math.max(0, account.limitBytes - (await usage(account)));
        free = free === null ? room : Math.min(free, room);
      }
      return { account, free };
    } catch { return null; }
  }));
  const fits = rated.filter((r) => r && (r.free === null || r.free > size)).sort((a, b) => (b.free ?? 0) - (a.free ?? 0));
  if (!fits.length) throw new Error(accounts.length ? 'No connected storage has room for this file, or none could be reached.' : 'Connect storage on your VidVault site first.');
  return fits.map((r) => r.account);
}

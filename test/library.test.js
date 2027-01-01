import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { keptParts, openForCutting, parseStamp, readAhead, stamp, tidy, writeParts } from '../docs/lib/cut.js';
import endpoints from '../docs/lib/endpoints.js';
import { imageType } from '../docs/lib/image.js';
import { addPicture, addVideo, copyVideo, fileName, lookInto, mergeAccounts, readAccount, removeCopy, saveDetails, updateIndex } from '../docs/lib/library.js';
import { prepare } from '../docs/lib/media.js';
import { pieceReader } from '../docs/lib/player.js';
import { createMeter, describeTransfer } from '../docs/lib/progress.js';
import { createQueue } from '../docs/lib/queue.js';
import { driverFor, testAccount } from '../docs/lib/storage/index.js';
import { megaLogin } from '../docs/lib/storage/mega.js';
import { cutFile, downloadFile, downloadStream, finished } from '../extension/download.js';
import { keepPieces, memoryStore, stableUrl } from '../extension/keep.js';
import { fakeDropbox, fakeGoogle, fakeMega, fakeS3, inMega, listen, makeSamples, repo, serveFile, tmp } from './helpers.js';

let clouds, accounts, samples, site;
const blob = new Blob([crypto.randomBytes(20 * 1024 * 1024)], { type: 'video/mp4' }); // more than one part everywhere
const whole = Buffer.from(await blob.arrayBuffer());
const details = { title: 'Ünïcode & (odd) "name" \'x\' [1]/2*!', ext: 'mp4', duration: 6, tags: ['a'] };
const thumbnail = new Blob(['jpeg'], { type: 'image/jpeg' });

before(async () => {
  clouds = { mega: await fakeMega(), google: await fakeGoogle(), s3: await fakeS3(), dropbox: await fakeDropbox() };
  Object.assign(endpoints, clouds.google.endpoints, clouds.dropbox.endpoints, { mega: `${clouds.mega.url}/` });
  accounts = [
    { id: 'g', name: 'Drive', ...clouds.google.account }, { id: 's', name: 'Bucket', ...clouds.s3.account },
    { id: 'm', name: 'MEGA', type: 'mega', config: await megaLogin({ email: 'mock@test', password: 'mock' }) },
    { id: 'd', name: 'Dropbox', ...clouds.dropbox.account },
  ];
  samples = tmp('samples');
  makeSamples(samples);
  let drops = 1;
  site = await listen((req, res) => {
    const name = path.basename(new URL(req.url, 'http://x').pathname);
    if (name === 'flaky.mp4') { // cuts the first answer off halfway
      if (drops-- > 0) { const data = fs.readFileSync(path.join(samples, 'clip.mp4')); res.writeHead(200, { 'Content-Length': data.length, 'Content-Type': 'video/mp4' }); res.write(data.subarray(0, 300_000)); setTimeout(() => res.destroy(), 200); return undefined; }
      return serveFile(req, res, path.join(samples, 'clip.mp4'));
    }
    if (name === 'norange.ts') delete req.headers.range;
    return serveFile(req, res, path.join(samples, name));
  });
});
after(() => { for (const c of [...Object.values(clouds), site]) c.close(); });

for (const index of [0, 1, 2, 3]) {
  test(`stores, lists, reads and deletes in ${['Google Drive', 'a bucket', 'MEGA', 'Dropbox'][index]}`, async () => {
    const account = accounts[index];
    await testAccount(account);
    const stages = [];
    if (index === 0) clouds.google.expire();
    if (index === 3) Object.assign(clouds.dropbox.state, { expire: true, loseAnswer: true });
    const video = await addVideo({ accounts, choice: account.id, blob, thumbnail, details, onStage: (s, p) => stages.push(p) });
    assert.equal(stages.at(-1), 1);
    const [read] = await readAccount(account);
    assert.equal(read.title, details.title);
    assert.deepEqual([read.id, read.size, read.ext, read.tags, read.duration], [video.id, blob.size, 'mp4', ['a'], 6]);
    const driver = driverFor(account);
    assert.ok(Buffer.from(await driver.read(read.file)).equals(whole));
    for (const [start, end] of [[0, 0], [1, 1], [5_000_001, 5_100_000], [whole.length - 7, whole.length - 1]]) {
      assert.ok(Buffer.from(await driver.read(read.file, { start, end })).equals(whole.subarray(start, end + 1)), `${start}-${end}`);
    }
    assert.equal(Buffer.from(await driver.read(read.thumb)).toString(), 'jpeg');

    // Changing details twice replaces the index instead of piling up copies.
    await saveDetails(accounts, { ...video, title: 'Two', updatedAt: Date.now() + 1 });
    await saveDetails(accounts, { ...video, title: 'Three', updatedAt: Date.now() + 2 });
    assert.equal((await driver.list()).filter((f) => f.name === 'vidvault-index.json').length, 1);
    assert.equal((await readAccount(account))[0].title, 'Three');

    // Losing the index loses the details, not the video.
    await driver.remove((await driver.list()).find((f) => f.name === 'vidvault-index.json').id);
    assert.equal((await readAccount(account))[0].title, 'Ünïcode & (odd) name \'x\' 1 2 !');

    await removeCopy(accounts, video, { accountId: account.id, file: read.file, thumb: read.thumb });
    assert.deepEqual(await readAccount(account), []);
    await driver.remove(read.file); // already gone is fine
  });
}

test('the sheet of small pictures goes wherever the video goes', async () => {
  const board = new Blob(['sheet']);
  for (const account of accounts) {
    const driver = driverFor(account);
    const video = await addVideo({ accounts, choice: account.id, blob, thumbnail, board, details });
    const [read] = await readAccount(account);
    assert.equal(Buffer.from(await driver.read(read.board)).toString(), 'sheet');
    assert.equal(await addPicture(account, video, board, 'board'), read.board, 'a second one was stored');
    await removeCopy(accounts, video, { ...video.copies[0], board: read.board });
    assert.deepEqual((await driver.list()).filter((f) => f.name.includes(video.id)), []);
    assert.equal(await addPicture(account, video, board, 'board'), null, 'stored for a deleted video');
  }
});

test('Dropbox: parts are read through links when the browser may not ask for them', async () => {
  const { state } = clouds.dropbox;
  const account = { id: 'fresh', ...clouds.dropbox.account }; // a new driver, which does not know yet what works
  const driver = driverFor(account);
  const id = await driver.put('reads \u{1F600} é.bin', blob);
  const real = globalThis.fetch;
  // Browsers fail the request when Dropbox turns down the question before it.
  globalThis.fetch = async (url, options) => { if (String(url).endsWith('/files/download') && new Headers(options?.headers).has('range')) throw new TypeError('CORS'); return real(url, options); };
  try {
    for (const start of [0, 5000, 900_000]) assert.ok(Buffer.from(await driver.read(id, { start, end: start + 999 })).equals(whole.subarray(start, start + 1000)));
    assert.equal(state.links, 1);
  } finally { globalThis.fetch = real; }
  assert.ok((await driver.list()).some((f) => f.name === 'reads  é.bin'));
  await assert.rejects(driver.read('id:gone', { start: 0, end: 9 }), /no longer in Dropbox/);
  await driver.remove(id);
  await assert.rejects(testAccount({ ...account, config: { ...account.config, refreshToken: 'x' } }), /Reconnect/);
});

test('images are recognised by their contents, and kept next to their thumbnails', async () => {
  const kinds = { 'photo.jpg': 'jpg', 'graphic.png': 'png', 'moving.gif': 'gif', 'modern.webp': 'webp', 'drawing.svg': 'svg', 'clip.mp4': null, 'clip.webm': null, 'clip.mkv': null, 'master.m3u8': null };
  for (const [name, kind] of Object.entries(kinds)) assert.equal(await imageType(new Blob([fs.readFileSync(path.join(samples, name))])), kind, name);
  const box = (brands) => new Blob([Buffer.concat([Buffer.from([0, 0, 0, 8 + brands.length]), Buffer.from(`ftyp${brands}`), Buffer.alloc(50)])]);
  assert.equal(await imageType(box('avif\0\0\0\0avifmif1')), 'avif');
  assert.equal(await imageType(box('mif1\0\0\0\0mif1avif')), 'avif');
  assert.equal(await imageType(box('heic\0\0\0\0mif1heic')), 'heic');
  assert.equal(await imageType(box('isom\0\0\0\0isommp41')), null);
  assert.equal(await imageType(new Blob(['<!doctype html><svg></svg>'])), null);
  await assert.rejects(prepare(new Blob(['nothing'])), /not a video or image/);

  const photo = new Blob([fs.readFileSync(path.join(samples, 'photo.jpg'))]);
  for (const account of accounts) {
    const image = await addVideo({ accounts, choice: account.id, blob: photo, thumbnail, details: { title: 'Hill', ext: 'jpg', width: 1600, height: 1066 } });
    const [read, ...rest] = await readAccount(account);
    assert.equal(rest.length, 0);
    assert.deepEqual([read.kind, read.title, read.ext, read.mime, read.size], ['image', 'Hill', 'jpg', 'image/jpeg', photo.size]);
    const driver = driverFor(account);
    assert.ok(Buffer.from(await driver.read(read.file)).equals(Buffer.from(await photo.arrayBuffer())));
    assert.equal(Buffer.from(await driver.read(read.thumb)).toString(), 'jpeg');
    await removeCopy(accounts, image, { accountId: account.id, file: read.file, thumb: read.thumb });
    assert.deepEqual(await readAccount(account), []);
  }
});

test('MEGA: many reads need one address, and an address that stopped working is replaced', async () => {
  const { net } = clouds.mega;
  const driver = driverFor(accounts[2]);
  const id = await driver.put('reads.bin', blob);
  const before = net.addresses;
  const part = async (start) => assert.ok(Buffer.from(await driver.read(id, { start, end: start + 999 })).equals(whole.subarray(start, start + 1000)));
  await Promise.all([part(0), part(5000), part(70_001)]);
  await part(900_000);
  assert.equal(net.addresses - before, 1);
  net.refuse = 1;
  await part(123);
  assert.equal(net.addresses - before, 2);
  net.refuse = 2;
  await assert.rejects(part(456), /403/);
  await driver.remove(id);
});

test('one video in two accounts is shown once, with the newest details', async () => {
  const video = await addVideo({ accounts, choice: 'g', blob, details: { ...details, title: 'Copied' } });
  await copyVideo({ accounts, video, to: 's', blob });
  await updateIndex(accounts[1], (videos) => { videos[video.id] = { ...videos[video.id], title: 'Newer', updatedAt: Date.now() + 5 }; });
  const merged = mergeAccounts(await Promise.all(accounts.map(async (account) => ({ account, videos: await readAccount(account) }))));
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, 'Newer');
  assert.deepEqual(merged[0].copies.map((c) => c.accountId), ['g', 's']);
  for (const copy of merged[0].copies) await removeCopy(accounts, merged[0], copy);
});

test('automatic choice prefers room, respects limits and moves on when an upload fails', async () => {
  const stages = [];
  clouds.s3.setFull(true);
  const pair = [{ ...accounts[1], limitBytes: 1e15 }, accounts[0]];
  const video = await addVideo({ accounts: pair, choice: 'auto', blob, details, onStage: (s) => stages.push(s) });
  clouds.s3.setFull(false);
  assert.deepEqual([...new Set(stages)], ['Uploading to Bucket', 'Uploading to Drive']);
  assert.equal(video.copies[0].accountId, 'g');
  await assert.rejects(addVideo({ accounts: [{ ...accounts[1], limitBytes: 1000 }], blob, details }), /has room/);
  await assert.rejects(addVideo({ accounts: [], blob, details }), /Connect storage/);
  await removeCopy(accounts, video, video.copies[0]);
});

test('explains wrong logins', async () => {
  await assert.rejects(megaLogin({ email: 'mock@test', password: 'no' }), /MEGA/);
  await assert.rejects(testAccount({ ...accounts[0], config: { ...accounts[0].config, refreshToken: 'x' } }), /Reconnect/);
  await assert.rejects(testAccount({ ...accounts[1], config: { ...accounts[1].config, secretAccessKey: 'x' } }), /refused these keys/);
  await assert.rejects(testAccount({ ...accounts[1], config: { ...accounts[1].config, bucket: 'nope' } }), /does not exist/);
});

test('an unreadable index is not overwritten', async () => {
  const video = await addVideo({ accounts, choice: 'g', blob: new Blob(['x']), details });
  const driver = driverFor(accounts[0]);
  const original = driver.read;
  driver.read = async () => { throw new Error('Google Drive: 500'); };
  await assert.rejects(saveDetails(accounts, video));
  driver.read = original;
  assert.equal((await readAccount(accounts[0]))[0].title, details.title);
  await removeCopy(accounts, video, video.copies[0]);
});

test('file names are safe and keep their id', () => {
  assert.equal(fileName('a/b:c\\d?', 'ABCDEFGHIJ', 'mp4'), 'a b c d [ABCDEFGHIJ].mp4');
  assert.equal(fileName('///', 'ABCDEFGHIJ', 'mp4'), 'Video [ABCDEFGHIJ].mp4');
  assert.ok(fileName('😀'.repeat(300), 'ABCDEFGHIJ', 'mp4').length < 200);
});

test('the player reads any part of a file through a small window', async () => {
  let reads = 0;
  const read = pieceReader({ read: async (_, { start, end }) => { reads++; return whole.subarray(start, end + 1); } }, 'x', whole.length);
  for (const start of [0, 2 * 1024 * 1024 - 1, 9_999_999, whole.length - 1, 0]) {
    const part = Buffer.from(await read(start, null));
    assert.ok(part.length && part.equals(whole.subarray(start, start + part.length)));
  }
  assert.equal((await read(100, 199)).length, 100);
  assert.ok(reads < 9);
});

const tools = () => ({ signal: new AbortController().signal, onStage() {} });
const get = (url, options) => fetch(url, options);
for (const name of ['master', 'split', 'locked']) {
  test(`joins an HLS stream (${name})`, async () => {
    const file = await downloadStream(get, `${site.url}/${name}.m3u8`, { ...tools(), length: 6 });
    const ready = await prepare(file.blob);
    assert.deepEqual([ready.ext, ready.details.width, ready.details.height, Math.round(ready.details.duration)], ['mp4', 640, 360, 6]);
  });
}
test('refuses streams it should not or cannot save', async () => {
  await assert.rejects(downloadStream(get, `${site.url}/master.m3u8`, { ...tools(), length: 60 }), /which file belongs/);
  await assert.rejects(downloadStream(get, `${site.url}/nothing.m3u8`, tools()), /HTTP 404/);
  fs.writeFileSync(path.join(samples, 'live.m3u8'), fs.readFileSync(path.join(samples, 'stream.m3u8'), 'utf8').replace(/#EXT-X-(ENDLIST|PLAYLIST-TYPE.*)/g, ''));
  await assert.rejects(downloadStream(get, `${site.url}/live.m3u8`, tools()), /live stream/);
});
test('MEGA: saves that start together share one folder, and no video goes missing', async () => {
  const mega = await fakeMega();
  const before = endpoints.mega;
  endpoints.mega = `${mega.url}/`;
  try {
    const config = await megaLogin({ email: 'mock@test', password: 'mock' });
    const account = (id) => ({ id, name: 'MEGA', type: 'mega', config });
    const save = (id, title) => addVideo({ accounts: [account(id)], choice: 'auto', blob: new Blob([crypto.randomBytes(5000)]), thumbnail, details: { ...details, title } });
    const titles = async (id) => (await readAccount(account(id))).map((v) => v.title).sort();
    await Promise.all([save('x', 'one'), save('x', 'two'), save('y', 'three')]);
    assert.deepEqual(await titles('z'), ['one', 'three', 'two']);
    const [{ files }] = mega.state.users.values();
    assert.equal(files.filter((f) => f.t === 1).length, 1);

    files.reverse(); // files come before their folder
    assert.deepEqual(await titles('z'), ['one', 'three', 'two']);

    // A second folder, as older versions could make: move the folder's newest video there.
    const [home] = files.filter((f) => f.t === 1);
    files.push({ ...home, h: 'SECOND00' });
    files.find((f) => f.t === 0 && f.s === 5000).p = 'SECOND00';
    assert.deepEqual(await titles('z'), ['one', 'three', 'two']);
    await save('z', 'four');
    assert.deepEqual(await titles('x'), ['four', 'one', 'three', 'two']);
  } finally { endpoints.mega = before; mega.close(); }
});
test('MEGA: files that were moved, added by hand or kept elsewhere are found', async () => {
  const mega = await fakeMega();
  const before = endpoints.mega;
  endpoints.mega = `${mega.url}/`;
  try {
    const config = await megaLogin({ email: 'mock@test', password: 'mock' });
    const account = { id: 'found', name: 'MEGA', type: 'mega', config };
    const small = new Blob([crypto.randomBytes(5000)]);
    for (const title of ['one', 'two']) await addVideo({ accounts: [account], choice: 'found', blob: small, thumbnail, details: { ...details, title } });
    const titles = async (a = account) => (await readAccount(a)).map((v) => v.title).sort();
    await inMega(mega, async (storage) => {
      const home = Object.values(storage.files).find((f) => f.name === 'VidVault');
      await storage.put(home, 'Wedding.MP4', Buffer.from('by hand'));
      await storage.put(home, 'notes.txt', Buffer.from('not shown'));
      const trip = await storage.mkdir('Trip');
      await storage.put(trip, 'Beach.jpeg', Buffer.from('a picture'));
      await storage.put(trip, 'Sunset.mov', Buffer.from('a video'));
    });
    assert.deepEqual(await titles(), ['Wedding', 'one', 'two']);
    assert.equal((await lookInto(account)).others, 2);
    const all = { ...account, everything: true };
    const videos = await readAccount(all);
    assert.deepEqual(videos.map((v) => [v.title, v.ext, v.kind]).sort(), [['Beach', 'jpg', 'image'], ['Sunset', 'mov', 'video'], ['Wedding', 'mp4', 'video'], ['one', 'mp4', 'video'], ['two', 'mp4', 'video']]);
    for (const v of videos) assert.match(v.id, /^[A-Za-z0-9]{10}$/);
    assert.deepEqual((await readAccount(all)).map((v) => v.id), videos.map((v) => v.id), 'ids change');

    // Details, pictures and copies work for those too.
    const [sunset] = mergeAccounts([{ account: all, videos }]).filter((v) => v.title === 'Sunset');
    await saveDetails([all], { ...sunset, title: 'Last evening', updatedAt: Date.now() });
    const thumb = await addPicture(all, sunset, thumbnail, 'thumb');
    const again = (await readAccount(all)).find((v) => v.id === sunset.id);
    assert.deepEqual([again.title, again.thumb], ['Last evening', thumb]);
    assert.equal((await lookInto(account)).others, 2);

    // The whole folder gets another name, as MEGA does when two are merged. The details come along.
    await inMega(mega, async (storage) => { await Object.values(storage.files).find((f) => f.name === 'VidVault').rename('VidVault (1)'); });
    assert.deepEqual((await readAccount(account)).map((v) => [v.title, v.tags]).sort(), [['one', ['a']], ['two', ['a']]]);
    await addVideo({ accounts: [account], choice: 'found', blob: small, thumbnail, details: { ...details, title: 'three' } });
    assert.deepEqual(await titles(), ['one', 'three', 'two']);

    // VidVault's own files are deleted. The person's other files go to the bin, and what is there is not shown.
    const left = mergeAccounts([{ account: all, videos: await readAccount(all) }]);
    for (const title of ['Last evening', 'one']) { const v = left.find((x) => x.title === title); await removeCopy([all], v, v.copies[0]); }
    await inMega(mega, async (storage) => assert.deepEqual(storage.trash.children.map((f) => f.name), ['Sunset.mov']));
    assert.deepEqual(await titles(all), ['Beach', 'Wedding', 'three', 'two']);
  } finally { endpoints.mega = before; mega.close(); }
});
test('files put in a storage folder by hand are shown in the others too', async () => {
  for (const account of accounts.filter((a) => a.type !== 'mega')) {
    const driver = driverFor(account);
    const id = await driver.put('By hand.webm', new Blob(['video']));
    const found = (await readAccount(account)).filter((v) => v.title === 'By hand');
    assert.deepEqual(found.map((v) => [v.ext, v.found, v.file]), [['webm', true, id]], account.name);
    await driver.remove(id);
  }
});
test('a dropped download continues where it stopped', async () => {
  const file = await downloadFile(get, `${site.url}/flaky.mp4`, tools());
  assert.ok(Buffer.from(await file.blob.arrayBuffer()).equals(fs.readFileSync(path.join(samples, 'clip.mp4'))));
});
test('MKV becomes MP4, MP4 and WebM stay as they are, and web pages are refused', async () => {
  const load = (name) => new Blob([fs.readFileSync(path.join(samples, name))]);
  assert.equal((await prepare(load('clip.mkv'), { name: 'clip.mkv' })).ext, 'mp4');
  for (const ext of ['mp4', 'webm']) { const b = load(`clip.${ext}`); const r = await prepare(b); assert.equal(r.ext, ext); assert.equal(r.blob, b); }
  await assert.rejects(prepare(new Blob(['<!doctype html>']), { name: 'x.mp4' }), /web page/);
  await assert.rejects(prepare(new Blob(['hello']), { name: 'x.txt' }), /not a video/);
});

test('the queue runs two at a time, cancels and retries', async () => {
  const queue = createQueue();
  let running = 0, most = 0, fail = true;
  const work = ({ signal }) => new Promise((resolve, reject) => { most = Math.max(most, ++running); signal.onabort = () => { running--; reject(signal.reason); }; setTimeout(() => { running--; resolve({ id: 'v' }); }, 30); });
  const ids = [1, 2, 3, 4].map((n) => queue.add(`job ${n}`, 'save', work));
  queue.cancel(ids[0]);
  queue.cancel(ids[3]);
  const bad = queue.add('bad', 'save', async () => { if (fail) throw new Error('no'); return { id: 'v' }; });
  while (queue.active()) await new Promise((r) => setTimeout(r, 10));
  const status = (id) => queue.list().find((j) => j.id === id).status;
  assert.deepEqual([...ids, bad].map(status), ['cancelled', 'done', 'done', 'cancelled', 'error']);
  assert.equal(most, 2);
  fail = false;
  queue.retry(bad);
  while (queue.active()) await new Promise((r) => setTimeout(r, 10));
  assert.equal(status(bad), 'done');
});

test('progress shows sizes, a steady speed and the time left', () => {
  let time = 0;
  const MB = 1024 * 1024;
  const meter = createMeter(() => time);
  meter.update({ loaded: 0, total: 500 * MB });
  assert.equal(describeTransfer(meter.read()), '0 B of 500 MB');
  for (let s = 1; s <= 20; s++) { time = s * 1000; meter.update({ loaded: s * 5 * MB, total: 500 * MB }); }
  assert.equal(describeTransfer(meter.read()), '100 MB of 500 MB · 5.0 MB/s · 1 min 20 s left');
  time += 8000; // nothing arrives any more
  assert.ok(meter.read().speed < 3 * MB);
  meter.update({ loaded: 50 * MB, total: 500 * MB }); // a piece is sent again
  assert.equal(meter.read().left, null);
  meter.update({ loaded: 10 * MB, total: 40 * MB, estimated: true });
  assert.match(describeTransfer(meter.read()), /^10 MB of about 40 MB/);
  assert.equal(describeTransfer({}), '');
});

test('says to reload the page when a link has expired', async () => {
  const no = async () => new Response('', { status: 403 });
  await assert.rejects(downloadFile(no, 'https://a.b/v.mp4', tools()), /HTTP 403.*Reload the page/);
  const pieces = async (url, options) => (url.endsWith('.ts') ? new Response('', { status: 403 }) : fetch(url, options));
  await assert.rejects(downloadStream(pieces, `${site.url}/master.m3u8`, tools()), /HTTP 403.*Reload the page/);
});

/** Serves the samples, counts the bytes it sends, and stops after a number of them. */
function counting({ limit = Infinity, ranges = true, status, swap = (name) => name } = {}) {
  const stop = new AbortController();
  const seen = { bytes: 0, urls: [] };
  const fetchIt = async (url, { headers, signal } = {}) => {
    const name = swap(path.basename(new URL(url).pathname));
    seen.urls.push(url);
    if (status && !name.endsWith('.m3u8')) return new Response('', { status });
    const all = new Headers(headers);
    if (!ranges) all.delete('range');
    const res = await fetch(`${site.url}/${name}`, { headers: all, signal });
    const body = res.body.pipeThrough(new TransformStream({
      async transform(chunk, controller) {
        if (seen.bytes >= limit) { stop.abort(new Error('stopped')); signal.throwIfAborted(); }
        for (let i = 0; i < chunk.length; i += 16384) controller.enqueue(chunk.slice(i, i + 16384));
        seen.bytes += chunk.length;
      },
    }));
    return Object.defineProperty(new Response(body, { status: res.status, headers: res.headers }), 'url', { value: url });
  };
  return { seen, get: fetchIt, tools: (store) => ({ signal: stop.signal, onStage() {}, store }) };
}
const read = async (b) => Buffer.from(await b.arrayBuffer());

test('an unfinished file continues, also through a new link', async () => {
  const original = fs.readFileSync(path.join(samples, 'clip.mp4'));
  const store = memoryStore();
  const first = counting({ limit: 700_000 });
  await assert.rejects(downloadFile(first.get, 'https://a.b/clip.mp4?token=one', first.tools(store)), /stopped/);
  const { bytes, total, done } = await store.kept();
  assert.ok(bytes >= 600_000 && total === original.length && !done, `${bytes} of ${total}`);

  const expired = counting({ status: 403 });
  await assert.rejects(downloadFile(expired.get, 'https://a.b/clip.mp4?token=one', expired.tools(store)), /Reload the page/);
  assert.equal((await store.kept()).bytes, bytes);

  const second = counting();
  const file = await downloadFile(second.get, 'https://c.d/clip.mp4?token=two', second.tools(store));
  assert.ok((await read(file.blob)).equals(original));
  assert.ok(second.seen.bytes <= original.length - bytes + 65536, `sent ${second.seen.bytes}`);
  assert.ok((await read((await finished(store)).blob)).equals(original)); // for when only the upload is missing
});

test('an unfinished file starts over when it changed or the site cannot continue', async () => {
  const original = fs.readFileSync(path.join(samples, 'clip.mp4'));
  const changed = Buffer.from(original);
  changed.fill(7, 0, 900_000); // same size, other contents
  fs.writeFileSync(path.join(samples, 'changed.mp4'), changed);
  for (const options of [{ swap: () => 'changed.mp4' }, { swap: () => 'clip.webm' }, { ranges: false }]) {
    const store = memoryStore();
    const first = counting({ limit: 500_000 });
    await assert.rejects(downloadFile(first.get, 'https://a.b/clip.mp4', first.tools(store)));
    const second = counting(options);
    const file = await downloadFile(second.get, 'https://a.b/clip.mp4', second.tools(store));
    assert.ok((await read(file.blob)).equals(fs.readFileSync(path.join(samples, options.swap?.() ?? 'clip.mp4'))), JSON.stringify(options));
  }
});

test('an unfinished stream continues, and gives the same video as in one go', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); // files carry the time they were made
  for (const name of ['master.m3u8', 'locked.m3u8', 'split.m3u8']) {
    const whole = counting();
    const expected = await read((await downloadStream(whole.get, `https://a.b/${name}`, whole.tools(memoryStore()))).blob);
    const store = memoryStore();
    const first = counting({ limit: whole.seen.bytes * 0.6 });
    await assert.rejects(downloadStream(first.get, `https://a.b/${name}?token=one`, first.tools(store)), /stopped/);
    assert.ok((await store.kept()).bytes > 100_000, `${name} kept ${(await store.kept()).bytes}`);
    const second = counting();
    const file = await downloadStream(second.get, `https://a.b/${name}?token=two`, second.tools(store));
    assert.ok((await read(file.blob)).equals(expected), name);
    assert.ok(second.seen.bytes < whole.seen.bytes * 0.8, `${name} sent ${second.seen.bytes} of ${whole.seen.bytes}`);
    assert.deepEqual((await store.names()).sort(), ['joined', 'meta.json']);
  }
});

test('kept pieces of a stream are dropped when the site now sends another video', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const other = (name) => (/\.ts$/.test(name) ? `other-${name}` : name);
  for (const file of fs.readdirSync(samples).filter((f) => /^stream\d+\.ts$/.test(f))) { const data = fs.readFileSync(path.join(samples, file)); data[100] ^= 1; fs.writeFileSync(path.join(samples, `other-${file}`), data); }
  const store = memoryStore();
  const first = counting({ limit: 900_000 });
  await assert.rejects(downloadStream(first.get, 'https://a.b/master.m3u8', first.tools(store)), /stopped/);
  const fresh = counting({ swap: other });
  const expected = await read((await downloadStream(fresh.get, 'https://a.b/master.m3u8', fresh.tools(memoryStore()))).blob);
  const second = counting({ swap: other });
  assert.ok((await read((await downloadStream(second.get, 'https://a.b/master.m3u8', second.tools(store))).blob)).equals(expected));
});

test('what a request brought in is kept when the reader stops it halfway', async () => {
  const data = new Uint8Array(crypto.randomBytes(1_000_000));
  const answer = async (url, { headers }) => {
    const from = Number(/=(\d+)/.exec(new Headers(headers).get('range'))[1]);
    return new Response(new ReadableStream({ start(c) { c.enqueue(data.subarray(from, from + 400_000)); } }), { status: 206, headers: { 'Content-Range': `bytes ${from}-999999/1000000` } });
  };
  const store = memoryStore();
  const stop = new AbortController();
  const res = await (await keepPieces(answer, store)).fetch('https://a.b/seg.ts', { headers: { Range: 'bytes=0-' }, signal: stop.signal });
  await res.body.getReader().read();
  stop.abort();
  await new Promise((r) => { setTimeout(r, 20); });
  assert.equal((await store.kept()).bytes, 400_000);
});

const frames = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-fps_mode', 'passthrough', '-f', 'framemd5', '-']).toString().split('\n').filter((l) => l && l[0] !== '#').map((l) => l.split(',')[5].trim());
test('saves only a section of a file or stream, from the complete frame before it', async () => {
  const [was, out] = [frames(path.join(samples, 'clip.mp4')), path.join(samples, 'section.mp4')];
  const matches = async (file, from, to, name) => {
    fs.writeFileSync(out, await read(file.blob));
    const now = frames(out);
    const extra = now.length - (to - from);
    assert.ok(file.cut && extra >= 0 && extra <= 3, `${name}: ${extra} frames more than wanted`);
    assert.deepEqual(now, was.slice(from, to + extra), name);
  };
  // A complete frame every 2 seconds, 24 frames a second.
  for (const [name, load] of [['clip.mp4', downloadFile], ['clip.mkv', downloadFile], ['master.m3u8', downloadStream], ['split.m3u8', downloadStream], ['locked.m3u8', downloadStream]]) {
    const store = memoryStore();
    const run = counting();
    await matches(await load(run.get, `https://a.b/${name}`, { ...run.tools(store), length: 6, section: { start: 2.5, end: 4.5 } }), 48, 108, name);
    assert.deepEqual((await store.names()).sort(), ['joined', 'meta.json'], name);
    assert.ok((await finished(store)).cut); // for when only the upload is missing
    await matches(await load(run.get, `https://a.b/${name}`, { ...run.tools(memoryStore()), section: { start: 4, end: 99 } }), 96, 144, `${name} to the end`);
    await assert.rejects(load(run.get, `https://a.b/${name}`, { ...run.tools(memoryStore()), section: { start: 60, end: null } }), /starts after the end. This video is 0:06/, name);
  }

  // A stopped one continues with what it has.
  const store = memoryStore();
  const section = { start: 0, end: 4 };
  const first = counting({ limit: 600_000 });
  await assert.rejects(downloadStream(first.get, 'https://a.b/master.m3u8', { ...first.tools(store), section }), /stopped/);
  const kept = (await store.kept()).bytes;
  assert.ok(kept > 100_000, `kept ${kept}`);
  const second = counting();
  await matches(await downloadStream(second.get, 'https://a.b/master.m3u8', { ...second.tools(store), section }), 0, 96, 'continued');

  // A site that only sends whole files: download it all, then cut.
  const whole = counting({ ranges: false });
  const other = memoryStore();
  const file = await downloadFile(whole.get, 'https://a.b/clip.mp4', { ...whole.tools(other), section });
  assert.ok(!file.cut);
  await matches(await cutFile(file, { start: 2, end: 4 }, { ...tools(), store: other }), 48, 96, 'cut afterwards');
  assert.deepEqual((await other.names()).sort(), ['joined', 'meta.json']);
});

test('cutting keeps every frame outside the cuts exactly as it was', async () => {
  assert.deepEqual(tidy([{ start: 5, end: 9 }, { start: -1, end: 2 }, { start: 8, end: 12 }, { start: 3, end: 3 }], 10), [{ start: 0, end: 2 }, { start: 5, end: 10 }]);
  assert.deepEqual(keptParts([{ start: 5, end: 9 }], 10), [{ start: 0, end: 5 }, { start: 9, end: 10 }]);
  for (const name of ['clip.mp4', 'clip.webm']) {
    const data = fs.readFileSync(path.join(samples, name));
    let failures = 2; // a dropped connection now and then is no reason to stop
    const file = await openForCutting({ size: data.length, read: async (start, end) => { if (start > 0 && failures-- > 0) throw new Error('dropped'); return new Uint8Array(data.subarray(start, end)); } }, { ahead: true });
    const { before: end } = await file.keys(5.6);
    const made = await writeParts(file, keptParts([{ start: 1, end }], 6));
    file.close();
    const out = path.join(samples, `cut-${name}`);
    fs.writeFileSync(out, await read(await made.temp.file()));
    const [was, now] = [frames(path.join(samples, name)), frames(out)];
    const first = Math.round(end * 24);
    const extra = now.length - 24 - (was.length - first);
    assert.ok(extra >= 0 && extra <= 3, `${name}: ${extra} frames more than wanted`);
    assert.deepEqual(now, [...was.slice(0, 24 + extra), ...was.slice(first)], name);
    const sound = Number(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', out]).toString().trim().split('\n').at(-1).replace(',', ''));
    assert.ok(Math.abs(sound - made.duration) < 0.1, `${name}: the sound ends at ${sound}, the picture at ${made.duration}`);
  }
  const ahead = readAhead(async (start, end) => new Uint8Array(whole.subarray(start, end)), whole.length);
  for (const [start, end] of [[0, 1], [4194300, 4194310], [3_000_000, 13_000_000], [whole.length - 5, whole.length], [100, 200]]) assert.ok(Buffer.from(await ahead(start, end)).equals(whole.subarray(start, end)), `${start}-${end}`);
  await assert.rejects(openForCutting({ size: 5000, read: async (start, end) => new Uint8Array(end - start) }), /cannot be cut/);
});

test('pieces that differ only in what looks like a token are never mixed up', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal(stableUrl('https://a.b/x/v.mp4?token=abc&id=5&e=1766600000'), stableUrl('https://c.d/x/v.mp4?id=5&token=xyz'));
  assert.notEqual(stableUrl('https://a.b/seg?n=1'), stableUrl('https://a.b/seg?n=2'));
  const list = fs.readFileSync(path.join(samples, 'stream.m3u8'), 'utf8');
  const odd = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/odd.m3u8') return new Response(list.replace(/^(\w+\.ts)$/gm, 'piece?token=$1'));
    return fetch(`${site.url}/${searchParams.get('token')}`, options);
  };
  const plain = await read((await downloadStream(get, `${site.url}/stream.m3u8`, tools())).blob);
  const store = memoryStore();
  assert.ok((await read((await downloadStream(odd, 'https://a.b/odd.m3u8', { ...tools(), store })).blob)).equals(plain));
});

test('the extension carries the same shared code as the site (npm run sync)', () => {
  const list = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)));
  for (const file of list(path.join(repo, 'extension/shared'))) assert.ok(fs.readFileSync(path.join(repo, 'extension/shared', file)).equals(fs.readFileSync(path.join(repo, 'docs', file))), file);
});

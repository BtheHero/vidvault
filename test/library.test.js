import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import endpoints from '../docs/lib/endpoints.js';
import { addVideo, copyVideo, fileName, mergeAccounts, readAccount, removeCopy, saveDetails, updateIndex } from '../docs/lib/library.js';
import { prepare } from '../docs/lib/media.js';
import { pieceReader } from '../docs/lib/player.js';
import { createMeter, describeTransfer } from '../docs/lib/progress.js';
import { createQueue } from '../docs/lib/queue.js';
import { driverFor, testAccount } from '../docs/lib/storage/index.js';
import { megaLogin } from '../docs/lib/storage/mega.js';
import { downloadFile, downloadStream } from '../extension/download.js';
import { fakeGoogle, fakeMega, fakeS3, listen, makeSamples, repo, serveFile, tmp } from './helpers.js';

let clouds, accounts, samples, site;
const blob = new Blob([crypto.randomBytes(20 * 1024 * 1024)], { type: 'video/mp4' }); // more than one part everywhere
const whole = Buffer.from(await blob.arrayBuffer());
const details = { title: 'Ünïcode & (odd) "name" \'x\' [1]/2*!', ext: 'mp4', duration: 6, tags: ['a'] };
const thumbnail = new Blob(['jpeg'], { type: 'image/jpeg' });

before(async () => {
  clouds = { mega: await fakeMega(), google: await fakeGoogle(), s3: await fakeS3() };
  Object.assign(endpoints, clouds.google.endpoints, { mega: `${clouds.mega.url}/` });
  accounts = [
    { id: 'g', name: 'Drive', ...clouds.google.account }, { id: 's', name: 'Bucket', ...clouds.s3.account },
    { id: 'm', name: 'MEGA', type: 'mega', config: await megaLogin({ email: 'mock@test', password: 'mock' }) },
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

for (const index of [0, 1, 2]) {
  test(`stores, lists, reads and deletes in ${['Google Drive', 'a bucket', 'MEGA'][index]}`, async () => {
    const account = accounts[index];
    await testAccount(account);
    const stages = [];
    if (index === 0) clouds.google.expire();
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

test('the extension carries the same shared code as the site (npm run sync)', () => {
  const list = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name)));
  for (const file of list(path.join(repo, 'extension/shared'))) assert.ok(fs.readFileSync(path.join(repo, 'extension/shared', file)).equals(fs.readFileSync(path.join(repo, 'docs', file))), file);
});

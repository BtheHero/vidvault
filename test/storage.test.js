import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { fakeGoogle, fakeMega, fakeS3, listen, makeSamples, serveFile, startApp, tmp } from './helpers.js';

const samples = tmp('samples');
let site, s3, mega, google, vv;
let accounts;

before(async () => {
  makeSamples(samples);
  site = await listen((req, res) => serveFile(req, res, path.join(samples, path.basename(req.url))));
  [s3, mega, google] = await Promise.all([fakeS3(), fakeMega(), fakeGoogle()]);
  Object.assign(process.env, {
    MEGA_GATEWAY: `${mega.url}/`, GOOGLE_API_URL: google.url, GOOGLE_TOKEN_URL: `${google.url}/token`,
  });
  vv = await startApp();
});
after(async () => {
  await vv.app.close();
  for (const s of [site, s3, mega, google]) s.close();
});

const importFrom = async (candidates, extra = {}) => vv.finish((await vv.call('POST', '/api/import', { candidates, ...extra })).data);
const videoOf = async (job) => {
  assert.equal(job.status, 'done', job.error);
  return (await vv.call('GET', `/api/videos/${job.videoId}`)).data;
};

test('connecting each kind of storage', async () => {
  assert.match((await vv.call('POST', '/api/accounts/mega', { name: 'M', email: 'mock@test', password: 'wrong' })).data.error, /MEGA/);
  assert.equal((await vv.call('POST', '/api/accounts/mega', { name: 'My MEGA', email: 'mock@test', password: 'mock' })).status, 200);
  const bucket = { name: 'My bucket', endpoint: s3.url, bucket: 'films', accessKeyId: 'good-key', secretAccessKey: 'x' };
  assert.match((await vv.call('POST', '/api/accounts/s3', { ...bucket, accessKeyId: 'bad' })).data.error, /refused these keys/);
  assert.match((await vv.call('POST', '/api/accounts/s3', { ...bucket, bucket: 'nope' })).data.error, /does not exist/);
  assert.equal((await vv.call('POST', '/api/accounts/s3', bucket)).status, 200);
  const { data: { url } } = await vv.call('POST', '/api/accounts/gdrive', { name: 'My Drive', clientId: 'cid', clientSecret: 'shh' });
  const consent = new URL(url);
  assert.equal(consent.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  const back = await vv.call('GET', `/api/oauth/gdrive/callback?code=c&state=${consent.searchParams.get('state')}`);
  assert.equal(back.headers.get('location'), '/#/storage?connected=1');
  assert.match((await vv.call('GET', '/api/oauth/gdrive/callback?code=c&state=forged')).headers.get('location'), /error=/);
  accounts = Object.fromEntries((await vv.call('GET', '/api/accounts')).data.map((a) => [a.type, a]));
  assert.deepEqual(Object.values(accounts).map((a) => a.error), [null, null, null, null]);
  assert.equal(accounts.gdrive.total, 15 * 1024 ** 3);
  // Nothing readable in the database file.
  const raw = fs.readFileSync(path.join(vv.config.dataDir, 'vidvault.db')) + fs.readFileSync(path.join(vv.config.dataDir, 'vidvault.db-wal'));
  assert.ok(!raw.includes('good-key') && !raw.includes('refresh'));
});

for (const type of ['s3', 'gdrive', 'mega']) {
  test(`${type}: store, stream any range, delete`, async () => {
    const video = await videoOf(await importFrom([{ mode: 'direct', url: `${site.url}/clip.mp4` }], { accountId: accounts[type].id, title: `On ${type}` }));
    assert.deepEqual(video.copies.map((c) => c.type), [type]);
    if (type === 'gdrive') google.expire();
    const all = await vv.bytes(video.id);
    assert.equal(all.body.length, video.size);
    fs.writeFileSync(path.join(samples, `${type}.mp4`), all.body);
    execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', path.join(samples, `${type}.mp4`), '-f', 'null', '-']);
    for (const [a, b] of [[0, 0], [0, 1], [1, 1], [12345, 54321], [500001, video.size - 1]]) {
      const part = await vv.bytes(video.id, `bytes=${a}-${b}`);
      assert.ok(part.body.equals(all.body.subarray(a, b + 1)), `${a}-${b}`);
    }
    assert.equal((await vv.call('DELETE', `/api/videos/${video.id}`)).status, 200);
    assert.equal((await vv.call('GET', `/api/videos/${video.id}`)).status, 404);
  });
}

test('copying and moving between services, and playing from whichever copy works', async () => {
  let video = await videoOf(await importFrom([{ mode: 'direct', url: `${site.url}/clip.mp4` }], { accountId: accounts.s3.id, title: 'Kept clip' }));
  const original = (await vv.bytes(video.id)).body;
  const copy = await vv.finish((await vv.call('POST', `/api/videos/${video.id}/copies`, { accountId: accounts.gdrive.id })).data);
  assert.equal(copy.status, 'done', copy.error);
  assert.equal((await vv.call('POST', `/api/videos/${video.id}/copies`, { accountId: accounts.gdrive.id })).status, 409);
  s3.objects.clear(); // the first copy vanishes; reads must fall back to Drive
  assert.ok((await vv.bytes(video.id)).body.equals(original));
  const s3Copy = video.copies[0];
  const move = await vv.finish((await vv.call('POST', `/api/videos/${video.id}/copies`, { accountId: accounts.mega.id, moveFrom: s3Copy.id })).data);
  assert.equal(move.status, 'done', move.error);
  video = (await vv.call('GET', `/api/videos/${video.id}`)).data;
  assert.deepEqual(video.copies.map((c) => c.type), ['gdrive', 'mega']);
  google.files.clear();
  assert.ok((await vv.bytes(video.id)).body.equals(original));
});

test('automatic choice prefers cloud room and falls through when an upload fails', async () => {
  const auto = await videoOf(await importFrom([{ mode: 'direct', url: `${site.url}/clip.mp4` }], { accountId: 'auto' }));
  assert.equal(auto.copies[0].type, 'mega'); // 50 TB in the mock
  await vv.call('PATCH', `/api/accounts/${accounts.mega.id}`, { limitBytes: 1000 });
  await vv.call('PATCH', `/api/accounts/${accounts.gdrive.id}`, { limitBytes: 1000 });
  s3.setFull(true);
  const fallback = await videoOf(await importFrom([{ mode: 'direct', url: `${site.url}/clip.mp4` }]));
  assert.equal(fallback.copies[0].type, 'local');
  s3.setFull(false);
});

test('search, tags, editing and removing an account', async () => {
  const { data: { videos } } = await vv.call('GET', '/api/videos?q=kept');
  assert.equal(videos.length, 1);
  const { data } = await vv.call('PATCH', `/api/videos/${videos[0].id}`, { tags: ['Music', 'music', ' live '], favorite: true });
  assert.deepEqual(data.tags, ['music', 'live']);
  assert.equal((await vv.call('GET', '/api/videos?tag=live&favorite=1')).data.total, 1);
  assert.equal((await vv.call('GET', '/api/videos?q=%25')).data.total, 0);
  assert.equal((await vv.call('GET', `/api/videos?account=${accounts.local.id}&sort=constructor`)).status, 200);
  assert.equal((await vv.call('DELETE', `/api/accounts/${accounts.mega.id}`)).status, 409);
  assert.equal((await vv.call('DELETE', `/api/accounts/${accounts.mega.id}?force=1`)).status, 200);
});

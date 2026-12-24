/*
 * Drives a real Firefox with the extension installed against a real VidVault.
 * Needs Firefox, geckodriver, ffmpeg and yt-dlp. Set FIREFOX_BIN and GECKODRIVER if they are not on PATH,
 * and SHOTS=<folder> to keep screenshots. Pass "extension" or "gallery" to run one half.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Builder, By, until } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import { fakeGoogle, fakeMega, listen, makeSamples, serveFile, startApp, tmp } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const UUID = '7b0c5f0e-6a53-4e0d-9d1b-0c6f3f6d1a11';
const EXT = `moz-extension://${UUID}`;
const shots = process.env.SHOTS;
const only = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const samples = tmp('samples');
makeSamples(samples);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', 'clip.mp4', '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', '-c:a', 'libopus', 'clip.webm'], { cwd: samples });

const html = (title, body) => `<!doctype html><meta charset=utf-8><title>${title}</title><style>body{margin:40px;font-family:sans-serif}video,iframe{width:640px;height:360px;background:#222;border:0}</style><h1>${title}</h1>${body}`;
const hls = '<video id=v controls muted></video><script src="/hls.js"></script><script>const p=new Hls();p.loadSource("/master.m3u8");p.attachMedia(v)</script>';
const pages = {
  '/file': html('(3) Plain file', '<video src="/members.webm" controls muted></video>'),
  '/hls': html('Streaming player', hls),
  '/memory': html('Built in memory', '<video id=v controls muted></video><script>fetch("/clip.webm").then(r=>r.blob()).then(b=>{v.src=URL.createObjectURL(b)})</script>'),
  '/framed': html('Framed player', `<iframe src="/inner"></iframe>`),
  '/inner': html('Inner', hls),
};
// "members.webm" needs both the login cookie and the right Referer, like many real sites.
const site = await listen((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pages[pathname]) { res.setHeader('Content-Type', 'text/html'); if (pathname === '/file') res.setHeader('Set-Cookie', 'member=yes; HttpOnly; Path=/'); return res.end(pages[pathname]); }
  if (pathname === '/hls.js') { res.setHeader('Content-Type', 'text/javascript'); return fs.createReadStream(path.join(here, '../node_modules/hls.js/dist/hls.min.js')).pipe(res); }
  if (pathname === '/members.webm') {
    if (!/member=yes/.test(req.headers.cookie ?? '') || !req.headers.referer?.startsWith(site.url)) { res.writeHead(403); return res.end(); }
    return serveFile(req, res, path.join(samples, 'clip.webm'));
  }
  return serveFile(req, res, path.join(samples, path.basename(pathname)));
});
const vv = await startApp();
const key = (await vv.call('POST', '/api/tokens', { name: 'Firefox' })).data.token;

const options = new firefox.Options().addArguments('-headless', '--width=1280', '--height=860')
  .setPreference('extensions.webextensions.uuids', JSON.stringify({ 'save-to-vidvault@vidvault.local': UUID }))
  .setPreference('network.proxy.type', 0)
  .setPreference('layout.css.prefers-color-scheme.content-override', process.env.DARK ? 0 : 1);
if (process.env.FIREFOX_BIN) options.setBinary(process.env.FIREFOX_BIN);
const driver = await new Builder().forBrowser('firefox').setFirefoxOptions(options)
  .setFirefoxService(new firefox.ServiceBuilder(process.env.GECKODRIVER).addArguments('--allow-system-access')).build();
const shot = async (name) => { if (shots) try { fs.writeFileSync(path.join(shots, `${name}${process.env.DARK ? '-dark' : ''}.png`), await driver.takeScreenshot(), 'base64'); } catch { /* some windows cannot be captured */ } };

/** Waits until one more job than before exists and has finished. */
async function saved(before) {
  for (let i = 0; i < 150; i++, await sleep(200)) {
    const jobs = (await vv.call('GET', '/api/jobs')).data;
    if (jobs.length > before && !['queued', 'running'].includes(jobs[0].status)) {
      assert.equal(jobs[0].status, 'done', jobs[0].error);
      return (await vv.call('GET', `/api/videos/${jobs[0].videoId}`)).data;
    }
  }
  throw new Error('timed out waiting for the save');
}
const jobCount = async () => (await vv.call('GET', '/api/jobs')).data.length;

let failures = 0;
async function step(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); } catch (err) { failures++; console.log(`FAIL ${name}\n     ${err.stack}`); await shot(`fail-${only ?? 'all'}-${failures}`); }
}

/** Opens the popup as a page in a second tab, pointed at the current one, and runs fn there. */
async function withPopup(fn) {
  const main = await driver.getWindowHandle();
  const url = await driver.getCurrentUrl();
  await driver.switchTo().newWindow('tab');
  await driver.get(`${EXT}/options.html`);
  const id = await driver.executeAsyncScript('const done = arguments[1]; browser.tabs.query({}).then((t) => done(t.find((x) => x.url === arguments[0]).id))', url);
  await driver.get(`${EXT}/popup.html?tab=${id}`);
  await driver.wait(until.elementIsVisible(driver.findElement(By.id('ready'))), 5000);
  await sleep(500);
  try { return await fn(); } finally { await driver.close(); await driver.switchTo().window(main); }
}

try {
  if (only !== 'gallery') {
  await driver.installAddon(path.join(here, '../extension'), true);
  await sleep(1000);
  const [first] = await driver.getAllWindowHandles();
  for (const h of (await driver.getAllWindowHandles()).slice(1)) { await driver.switchTo().window(h); await driver.close(); }
  await driver.switchTo().window(first);

  await step('connects from the settings page, and explains a wrong key', async () => {
    await driver.get(`${EXT}/options.html`);
    await driver.findElement(By.id('server')).sendKeys(`${vv.base}/`);
    await driver.findElement(By.id('key')).sendKeys('vv_wrong');
    await driver.findElement(By.css('button.main')).click();
    await driver.wait(until.elementTextContains(driver.findElement(By.id('status')), 'not valid'), 5000);
    await driver.findElement(By.id('key')).clear();
    await driver.findElement(By.id('key')).sendKeys(key);
    await driver.findElement(By.css('button.main')).click();
    await driver.wait(until.elementTextContains(driver.findElement(By.id('status')), 'Connected'), 5000);
    await shot('ext-options');
  });

  await step('button on a player saves a stream', async () => {
    await driver.get(`${site.url}/hls`);
    await sleep(1500);
    const before = await jobCount();
    const box = await driver.findElement(By.css('video')).getRect();
    const at = (x, y) => driver.actions({ async: true }).move({ x: Math.round(box.x + x), y: Math.round(box.y + y) });
    await at(300, 180).perform();
    await at(310, 190).pause(300).perform();
    await shot('ext-button');
    await at(60, 28).click().perform();
    const video = await saved(before);
    assert.equal(video.title, 'Streaming player');
    assert.equal(Math.round(video.duration), 6);
    assert.equal(video.pageUrl, `${site.url}/hls`);
  });

  await step('popup lists the master playlist only, and saves it', async () => {
    const before = await jobCount();
    await withPopup(async () => {
      const files = await driver.findElements(By.css('#files .item .clip:first-child'));
      const names = await Promise.all(files.map((f) => f.getText()));
      assert.deepEqual(names, ['master.m3u8']);
      await shot('ext-popup');
      await driver.findElement(By.xpath("//*[@id='files']//button[text()='Save']")).click();
      await saved(before);
    });
  });

  await step('members-only file: refused without login, saved with it', async () => {
    await driver.get(`${site.url}/file`);
    await sleep(1000);
    let before = await jobCount();
    await withPopup(async () => {
      await driver.findElement(By.xpath("//*[@id='files']//button[text()='Save']")).click();
      await assert.rejects(saved(before), /HTTP 403/);
      before = await jobCount();
    });
    // The permission prompt for login data is browser UI, so set the choice directly.
    await driver.executeScript('0');
    await withPopup(async () => {
      await driver.executeAsyncScript("browser.storage.local.set({ useLogin: true }).then(arguments[0])");
      await driver.navigate().refresh();
      await sleep(1000);
      await driver.findElement(By.css('#videos button.main')).click();
      const video = await saved(before);
      assert.equal(video.title, 'Plain file');
      await driver.executeAsyncScript("browser.storage.local.set({ useLogin: false }).then(arguments[0])");
    });
  });

  await step('members-only file sent through the browser', async () => {
    const before = await jobCount();
    await withPopup(async () => {
      await driver.findElement(By.xpath("//*[@id='files']//button[text()='Send']")).click();
      assert.equal((await saved(before)).title, 'Plain file');
    });
  });

  await step('video that only exists in the page\'s memory', async () => {
    await driver.get(`${site.url}/memory`);
    await sleep(1000);
    const before = await jobCount();
    await withPopup(async () => {
      await driver.findElement(By.css('#videos button.main')).click();
      const video = await saved(before);
      assert.equal(video.title, 'Built in memory');
    });
  });

  await step('player inside a frame', async () => {
    await driver.get(`${site.url}/framed`);
    await sleep(1500);
    const before = await jobCount();
    await withPopup(async () => {
      await driver.findElement(By.css('#videos button.main')).click();
      const video = await saved(before);
      assert.equal(video.title, 'Framed player');
      assert.equal(Math.round(video.duration), 6);
    });
  });
  }

  if (only !== 'extension') {
  const clouds = await Promise.all([fakeMega(), fakeGoogle()]);
  Object.assign(process.env, { MEGA_GATEWAY: `${clouds[0].url}/`, GOOGLE_API_URL: clouds[1].url, GOOGLE_TOKEN_URL: `${clouds[1].url}/token` });
  await vv.call('POST', '/api/accounts/mega', { name: 'MEGA', email: 'mock@test', password: 'mock' });
  const { url } = (await vv.call('POST', '/api/accounts/gdrive', { name: 'Google Drive', clientId: 'c', clientSecret: 'shh' })).data;
  await vv.call('GET', `/api/oauth/gdrive/callback?code=c&state=${new URL(url).searchParams.get('state')}`);
  const accounts = (await vv.call('GET', '/api/accounts')).data;
  const titles = ['Built in memory', 'Harbour at dawn, long take', 'Workshop: joining two boards without screws', 'Clip', 'Street concert', 'A very long title that keeps going well past two lines on a card to show how it gets cut off at the end'];
  const jobs = await Promise.all(titles.map((title, i) => vv.call('POST', '/api/import', { title, pageUrl: `${site.url}/hls`, accountId: accounts[i % 3].id, tags: i % 2 ? ['travel'] : ['how-to'], candidates: [{ mode: 'direct', url: `${site.url}/clip.webm` }] })));
  for (const job of jobs) assert.equal((await vv.finish(job.data)).status, 'done');

  await step('gallery site: sign in, play, seek, edit, search, delete', async () => {
    await driver.get(vv.base);
    await driver.wait(until.elementLocated(By.name('password')), 5000).sendKeys('test-pass');
    await driver.findElement(By.css('button.main')).click();
    await driver.wait(until.elementLocated(By.css('.card')), 5000);
    await sleep(600);
    await shot('gallery');
    await driver.manage().window().setRect({ width: 460, height: 860 });
    await sleep(300);
    assert.ok(await driver.executeScript('return document.documentElement.scrollWidth <= innerWidth'), 'page scrolls sideways on a phone');
    await shot('gallery-narrow');
    await driver.manage().window().setRect({ width: 1280, height: 860 });
    await driver.findElement(By.xpath("//a[contains(@class,'card')][.//h3[text()='Built in memory']]")).click();
    const player = await driver.wait(until.elementLocated(By.css('.watch video')), 5000);
    const played = await driver.executeAsyncScript(`const [v, done] = arguments; v.muted = true;
      const go = () => { v.currentTime = 4; v.onseeked = () => { v.play(); setTimeout(() => done([v.currentTime, v.duration, v.videoWidth]), 800); }; };
      v.readyState ? go() : (v.onloadedmetadata = go); v.onerror = () => done('error ' + v.error.message);`, player);
    assert.ok(played[0] > 4 && Math.round(played[1]) === 6 && played[2] === 640, String(played));
    await driver.findElement(By.xpath("//button[text()='Edit details']")).click();
    const title = await driver.findElement(By.css('dialog [name=title]'));
    await title.clear(); await title.sendKeys('Renamed');
    const tags = await driver.findElement(By.css('dialog [name=tags]'));
    await tags.clear(); await tags.sendKeys('Demo, clips');
    await driver.findElement(By.xpath("//button[text()='Save details']")).click();
    await driver.wait(until.elementLocated(By.xpath("//h1[text()='Renamed']")), 5000);
    await shot('video');
    await driver.findElement(By.css('.search')).sendKeys('demo');
    await driver.wait(async () => (await driver.findElements(By.css('.card'))).length === 1, 5000);
    await driver.findElement(By.css('.card')).click();
    await driver.wait(until.elementLocated(By.xpath("//button[text()='Delete']")), 5000).click();
    await driver.findElement(By.xpath("//button[text()='Delete video']")).click();
    await driver.wait(until.elementLocated(By.xpath("//h1[text()='Nothing matches']")), 5000);
    for (const p of ['activity', 'storage', 'extension']) { await driver.get(`${vv.base}/#/${p}`); await sleep(500); await shot(p); }
  });
  for (const c of clouds) c.close();
  }
} finally {
  await driver.quit();
  await vv.app.close();
  site.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);

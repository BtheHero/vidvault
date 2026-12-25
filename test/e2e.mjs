/*
 * Drives a real Firefox with the extension installed against the real site, with local stand-ins for the clouds.
 * Needs Firefox, geckodriver and ffmpeg. Set FIREFOX_BIN and GECKODRIVER if they are not on PATH, and
 * SHOTS=<folder> to keep screenshots. Pass "extension" or "gallery" to run one half.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Builder, By, Key, until } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import { fakeGoogle, fakeMega, fakeS3, listen, makeSamples, repo, serveFile, serveSite, tmp } from './helpers.js';

const UUID = '7b0c5f0e-6a53-4e0d-9d1b-0c6f3f6d1a11';
const EXT = `moz-extension://${UUID}`;
const shots = process.env.SHOTS;
const only = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const samples = tmp('samples');
makeSamples(samples);
const html = (title, body) => `<!doctype html><meta charset=utf-8><title>${title}</title><style>body{margin:40px;font-family:sans-serif}video,iframe{width:640px;height:360px;background:#222;border:0}</style><h1>${title}</h1>${body}`;
const hls = (name) => `<video id=v controls muted></video><script src="/hls.js"></script><script>const p=new Hls();p.loadSource("/${name}.m3u8");p.attachMedia(v)</script>`;
const loads = (name) => `<script>fetch("/${name}").then(r=>r.text())</script>`;
const pages = {
  '/file': html('(3) Plain file', '<video src="/members.webm" controls muted></video>'),
  '/hls': html('Streaming player', hls('master')),
  '/locked': html('Encrypted pieces', hls('locked')),
  '/dash1': html('Dash timeline', loads('timeline.mpd')),
  '/dash2': html('Dash numbers', loads('numbers.mpd')),
  '/dash3': html('Dash files', loads('files.mpd')),
  '/memory': html('Built in memory', '<video id=v controls muted></video><script>fetch("/clip.webm").then(r=>r.blob()).then(b=>{v.src=URL.createObjectURL(b)})</script>'),
  '/framed': html('Framed player', '<iframe src="/inner"></iframe>'),
  '/inner': html('Inner', hls('split')),
  '/linked': html('Page behind a link', '<meta property="og:video" content="/clip.mkv">'),
  '/crawl': html('Slow site', '<video src="/slow.mp4" preload="metadata" muted></video>'),
  '/empty': html('Nothing here', '<p>Text</p>'),
};
fs.copyFileSync(path.join(samples, 'clip.mp4'), path.join(samples, 'whole.mp4'));
fs.writeFileSync(path.join(samples, 'files.mpd'), `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT6S"><Period><AdaptationSet mimeType="video/mp4">
  <Representation id="v" bandwidth="2000000" width="640" height="360" codecs="avc1.64001e,mp4a.40.2"><BaseURL>whole.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`);
// "members.webm" needs both the login cookie and the right Referer, like many real sites.
let visit = 0;
const asked = []; // where each request for the slow file began
const web = await listen((req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  if (pages[pathname]) { res.setHeader('Content-Type', 'text/html'); if (pathname === '/file') res.setHeader('Set-Cookie', 'member=yes; HttpOnly; Path=/'); return res.end(pages[pathname]); }
  if (pathname === '/hls.js') { res.setHeader('Content-Type', 'text/javascript'); return fs.createReadStream(path.join(repo, 'node_modules/hls.js/dist/hls.min.js')).pipe(res); }
  if (pathname === '/visit') { // each visit gets a new link, and the older ones stop working
    visit++;
    res.setHeader('Content-Type', 'text/html');
    return res.end(html('Links that expire', `<video src="/slow-visit.mp4?token=${visit}" preload="metadata" muted></video>`));
  }
  if (pathname.startsWith('/slow')) { // about 400 KB a second
    if (pathname === '/slow-visit.mp4' && searchParams.get('token') !== String(visit)) { res.writeHead(403); return res.end(); }
    const data = fs.readFileSync(path.join(samples, 'clip.mp4'));
    let at = Number(/bytes=(\d+)/.exec(req.headers.range ?? '')?.[1] ?? 0);
    asked.push(at);
    res.writeHead(req.headers.range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Content-Length': data.length - at, 'Accept-Ranges': 'bytes', ...(req.headers.range && { 'Content-Range': `bytes ${at}-${data.length - 1}/${data.length}` }) });
    const timer = setInterval(() => { res.write(data.subarray(at, at += 40_000)); if (at >= data.length) { clearInterval(timer); res.end(); } }, 100);
    return res.on('close', () => clearInterval(timer));
  }
  if (pathname === '/members.webm') {
    if (!/member=yes/.test(req.headers.cookie ?? '') || !req.headers.referer?.startsWith(web.url) || req.headers['x-vidvault-request']) { res.writeHead(403); return res.end(); }
    return serveFile(req, res, path.join(samples, 'clip.webm'));
  }
  return serveFile(req, res, path.join(samples, path.basename(pathname)));
});

const [mega, google, s3] = await Promise.all([fakeMega(), fakeGoogle(), fakeS3()]);
const endpoints = { ...google.endpoints, mega: `${mega.url}/` };
// Browsers slow down timers started by other timers, so one started by an answer from the network can overtake them.
// That made uploads to MEGA hang now and then. This page saves videos while it also reads the library, over and over.
const again = `<!doctype html><script type="module">
  import { driverFor } from './lib/storage/index.js';
  import { addVideo, readAccount, removeCopy } from './lib/library.js';
  window.again = async () => {
    const account = { ...JSON.parse(localStorage.getItem('vidvault.accounts')).find((a) => a.type === 'mega'), id: 'again' };
    const until = Date.now() + 12_000;
    const saved = [];
    let hangs = false;
    const save = async () => {
      while (Date.now() < until && !hangs) {
        const task = addVideo({ accounts: [account], choice: 'auto', blob: new Blob([new Uint8Array(1_400_000)]), thumbnail: new Blob([new Uint8Array(9000)]), details: { title: 'again ' + saved.length, ext: 'mp4' } });
        const video = await Promise.race([task, new Promise((r) => setTimeout(r, 5000))]);
        if (video) saved.push(video); else hangs = true;
      }
    };
    const read = async () => { while (Date.now() < until && !hangs) { await readAccount(account).catch(() => {}); await new Promise((r) => setTimeout(r, Math.random() * 60)); } };
    await Promise.all([save(), read()]);
    if (hangs) return 'hangs after ' + saved.length;
    for (const video of saved) await removeCopy([account], video, video.copies[0]);
    return saved.length > 10 ? 'fine' : 'only ' + saved.length;
  };
</script>`;
const site = await serveSite(endpoints, { 'again.html': again });
const home = `${site.url}/vidvault/`;
const extension = path.join(tmp('extension'), 'extension');
fs.cpSync(path.join(repo, 'extension'), extension, { recursive: true });
fs.writeFileSync(path.join(extension, 'shared/lib/endpoints.js'), `export default ${JSON.stringify(endpoints)}`);

const downloads = tmp('downloads');
const options = new firefox.Options().addArguments('-headless', '--width=1280', '--height=860')
  .setPreference('extensions.webextensions.uuids', JSON.stringify({ 'save-to-vidvault@vidvault.local': UUID }))
  .setPreference('network.proxy.type', 0)
  .setPreference('browser.download.folderList', 2).setPreference('browser.download.dir', downloads)
  .setPreference('layout.css.prefers-color-scheme.content-override', process.env.DARK ? 0 : 1);
if (process.env.FIREFOX_BIN) options.setBinary(process.env.FIREFOX_BIN);
const driver = await new Builder().forBrowser('firefox').setFirefoxOptions(options)
  .setFirefoxService(new firefox.ServiceBuilder(process.env.GECKODRIVER).addArguments('--allow-system-access')).build();
await driver.manage().setTimeouts({ script: 40_000 });
const shot = async (name) => { if (shots) try { fs.writeFileSync(path.join(shots, `${name}${process.env.DARK ? '-dark' : ''}.png`), await driver.takeScreenshot(), 'base64'); } catch { /* some windows cannot be captured */ } };
const button = (text) => driver.wait(until.elementLocated(By.xpath(`//button[normalize-space()='${text}'][not(ancestor::*[@hidden])]`)), 8000);
const fill = async (values) => { for (const [name, value] of Object.entries(values)) { const el = await driver.findElement(By.css(`dialog [name=${name}]`)); await el.clear(); await el.sendKeys(value); } };
const text = (words) => driver.wait(until.elementLocated(By.xpath(`//*[contains(text(),${JSON.stringify(words)})]`)), 12_000);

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
  await sleep(700);
  try { return await fn(); } finally { await driver.close(); await driver.switchTo().window(main); }
}
const inExtension = (code, ...args) => driver.executeAsyncScript(`const done = arguments[arguments.length - 1]; browser.runtime.sendMessage(${code}).then(done)`, ...args);

/** Waits for the newest job to finish, then looks at what really arrived in the bucket. Runs inside the popup. */
async function saved({ title, ext = 'mp4', page }) {
  for (let i = 0; ; i++, await sleep(200)) {
    const [job] = (await inExtension("{ type: 'state', tabId: 0 }")).value.jobs;
    if (i > 100) throw new Error(`timed out: ${JSON.stringify(job)}`);
    if (!job || ['queued', 'running'].includes(job.status)) continue;
    assert.equal(job.status, 'done', job.error);
    assert.equal(job.title, title);
    const index = JSON.parse(s3.objects.get('vidvault/vidvault-index.json').data);
    const entry = index.videos[job.videoId];
    assert.equal(entry.title, title);
    if (page) assert.equal(entry.pageUrl, web.url + page);
    assert.deepEqual([entry.width, entry.height, Math.round(entry.duration)], [640, 360, 6]);
    const file = [...s3.objects].find(([key]) => key.includes(`[${job.videoId}].${ext}`));
    assert.ok(file?.[1].data.length > 100_000, 'the file is missing or small');
    assert.ok(s3.objects.get(`vidvault/[${job.videoId}].jpg`)?.data.length > 1000, 'no thumbnail');
    assert.ok(s3.objects.get(`vidvault/[${job.videoId}].frames.jpg`)?.data.length > 10_000, 'no preview pictures');
    return entry;
  }
}
const pressSave = async (where = '#videos') => (await driver.findElement(By.xpath(`//*[@id='${where.slice(1)}']//button[text()='Save']`))).click();

const connectBucket = async () => {
  await driver.get(`${home}#/storage`);
  await (await driver.wait(until.elementLocated(By.xpath("//b[text()='S3-compatible']")), 5000)).click();
  await fill({ endpoint: s3.url, bucket: 'films', accessKeyId: 'good-key', secretAccessKey: 'wrong' });
  await (await button('Connect bucket')).click();
  await text('refused these keys');
  await fill({ secretAccessKey: 'good-secret' });
  await (await button('Connect bucket')).click();
  await driver.wait(until.elementLocated(By.xpath("//div[@class='account']//b[text()='My bucket']")), 8000);
};

try {
  if (only !== 'gallery') {
    await driver.installAddon(extension, true);
    await sleep(1000);
    const [first] = await driver.getAllWindowHandles();
    for (const h of (await driver.getAllWindowHandles()).slice(1)) { await driver.switchTo().window(h); await driver.close(); }
    await driver.switchTo().window(first);

    await step('connects to the gallery from its button, and only when asked', async () => {
      await driver.get(`${web.url}/empty`);
      await withPopup(async () => { assert.ok(await driver.findElement(By.id('lost')).isDisplayed()); });
      await connectBucket();
      assert.equal(await driver.findElement(By.css('html')).getAttribute('data-vidvault-extension'), null);
      await withPopup(async () => {
        await shot('ext-connect');
        await driver.findElement(By.id('connect')).click();
        await driver.wait(until.elementIsVisible(driver.findElement(By.id('ready'))), 5000);
      });
      await driver.get(`${home}#/extension`);
      await text('The extension is connected to this gallery');
    });

    await step('button on a player saves a stream', async () => {
      await driver.get(`${web.url}/hls`);
      await sleep(1500);
      const box = await driver.findElement(By.css('video')).getRect();
      const at = (x, y) => driver.actions({ async: true }).move({ x: Math.round(box.x + x), y: Math.round(box.y + y) });
      await at(300, 180).perform();
      await at(310, 190).pause(300).perform();
      await shot('ext-button');
      await at(60, 28).click().perform();
      await withPopup(() => saved({ title: 'Streaming player', page: '/hls' }));
    });

    await step('popup lists the master playlist only, and saves it', async () => {
      await withPopup(async () => {
        const files = await driver.findElements(By.css('#files .item .clip:first-child'));
        assert.deepEqual(await Promise.all(files.map((f) => f.getText())), ['master.m3u8']);
        await pressSave('#files');
        await saved({ title: 'Streaming player' });
        await sleep(1200);
        await shot('ext-popup');
      });
    });

    for (const [page, title, where, ext] of [
      ['/file', 'Plain file', '#videos', 'webm'], ['/locked', 'Encrypted pieces', '#videos'], ['/framed', 'Framed player', '#videos'], ['/memory', 'Built in memory', '#videos', 'webm'],
      ['/dash1', 'Dash timeline', '#files'], ['/dash2', 'Dash numbers', '#files'], ['/dash3', 'Dash files', '#files'],
    ]) {
      await step(`saves: ${title}`, async () => {
        await driver.get(web.url + page);
        await sleep(1500);
        await withPopup(async () => { await pressSave(where); await saved({ title, ext, page }); });
      });
    }

    await step('saves only a section, and another one after it', async () => {
      await driver.get(`${web.url}/hls`);
      await sleep(1500);
      const arrives = async (title, seconds) => {
        const job = await driver.wait(async () => { const j = (await inExtension("{ type: 'state', tabId: 0 }")).value.jobs.find((x) => x.title === title); if (j?.status === 'error') throw new Error(j.error); return j?.status === 'done' && j; }, 15000);
        const { duration } = JSON.parse(s3.objects.get('vidvault/vidvault-index.json').data).videos[job.videoId];
        assert.ok(Math.abs(duration - seconds) < 0.2, `${title} is ${duration} s long`);
      };
      const set = (id, value) => driver.executeScript('const i = document.getElementById(arguments[0]); i.value = arguments[1]; i.dispatchEvent(new Event("input", { bubbles: true }))', id, value);
      await driver.executeScript('v.currentTime = 4');
      await withPopup(async () => {
        await driver.findElement(By.id('part-on')).click();
        await set('part-from', '0:05');
        await set('part-to', '0:03');
        await pressSave('#videos');
        await driver.wait(until.elementTextContains(driver.findElement(By.id('problem')), 'must end after it starts'), 3000);
        await set('part-from', '0:02');
        await driver.findElement(By.id('to-now')).click();
        await driver.wait(async () => await driver.findElement(By.id('part-to')).getAttribute('value') === '0:04', 3000);
        await shot('ext-section');
        await pressSave('#videos');
        await arrives('Streaming player (0:02 to 0:04)', 2);
        await set('part-from', '0:04');
        await set('part-to', '');
        await pressSave('#videos');
        await arrives('Streaming player (0:04 to the end)', 2);
        await shot('ext-section-saved');
      });
      for (const [page, title, where] of [['/dash2', 'Dash numbers', '#files'], ['/memory', 'Built in memory', '#videos']]) {
        await driver.get(web.url + page);
        await sleep(1500);
        await withPopup(async () => {
          await driver.findElement(By.id('part-on')).click();
          await set('part-from', '0:02');
          await pressSave(where);
          await arrives(`${title} (0:02 to the end)`, page === '/memory' ? 6 : 4); // the file in memory has one complete frame only
        });
      }
    });

    await step('shows size, speed and time left while it works', async () => {
      await driver.get(`${web.url}/crawl`);
      await sleep(1000);
      await withPopup(async () => {
        await pressSave('#videos');
        const line = () => driver.executeScript('return document.querySelector("#jobs .transfer")?.textContent');
        await driver.wait(async () => /^[\d.]+ [KM]B of 1\.[45] MB · \d+ KB\/s · \d+ s left$/.test(await line()), 6000).catch(async () => { throw new Error(`saw: ${await line()}`); });
        await shot('ext-progress');
        await saved({ title: 'Slow site', page: '/crawl' });
      });
    });

    const row = () => driver.executeScript('return document.querySelector("#jobs .item")?.innerText ?? ""');
    const rowShows = (pattern, ms = 8000) => driver.wait(async () => pattern.test(await row()), ms).catch(async () => { throw new Error(`wanted ${pattern}, saw: ${await row()}`); });
    const pressRow = async (label) => (await driver.wait(until.elementLocated(By.xpath(`//*[@id='jobs']/div[1]//button[text()='${label}']`)), 5000)).click();

    await step('pauses, survives a restart of the extension and resumes', async () => {
      await driver.get(`${web.url}/crawl`);
      await sleep(1000);
      const main = await driver.getWindowHandle();
      await withPopup(async () => {
        await pressSave('#videos');
        await rowShows(/[6-9]\d\d KB of/);
        await pressRow('Pause');
        await rowShows(/Paused\n\d+ KB of 1\.[45] MB kept/);
        await shot('ext-paused');
        await inExtension("{ type: 'state', tabId: 0 }");
        await driver.executeScript('setTimeout(() => browser.runtime.reload(), 200)'); // closes this tab
        await sleep(2500);
        await driver.switchTo().window(main);
        await driver.switchTo().newWindow('tab');
      });
      await withPopup(async () => {
        await rowShows(/Slow site\nPaused\n\d+ KB of 1\.[45] MB kept/);
        asked.length = 0;
        await pressRow('Resume');
        await saved({ title: 'Slow site', page: '/crawl' });
        assert.ok(asked.length === 1 && asked[0] > 400_000, `asked from ${asked}`);
        assert.equal(await driver.executeScript('return browser.storage.local.get("unfinished").then((x) => x.unfinished.length)'), 0);
        assert.deepEqual(await driver.executeScript(`return (async () => { const all = []; for await (const k of (await (await navigator.storage.getDirectory()).getDirectoryHandle('vidvault-unfinished')).keys()) all.push(k); return all; })()`), []);
      });
    });

    await step('continues through a new link when the old one expired, and forgets a removed one', async () => {
      await driver.get(`${web.url}/visit`);
      await sleep(1000);
      await withPopup(async () => {
        await pressSave('#videos');
        await rowShows(/[6-9]\d\d KB of/);
        await pressRow('Pause');
        visit++;
        await pressRow('Resume');
        await rowShows(/HTTP 403.*Reload the page.*\n\d+ KB of 1\.[45] MB kept/);
        await shot('ext-expired');
      });
      await driver.get(`${web.url}/visit`);
      await sleep(1000);
      await withPopup(async () => {
        asked.length = 0;
        await pressSave('#videos');
        await saved({ title: 'Links that expire', page: '/visit' });
        assert.ok(asked.some((at) => at > 400_000) && !asked.slice(1).includes(0), `asked from ${asked}`);
        assert.equal((await inExtension("{ type: 'state', tabId: 0 }")).value.jobs.filter((j) => j.title === 'Links that expire').length, 1);
      });
      await driver.get(`${web.url}/crawl`);
      await sleep(1000);
      await withPopup(async () => {
        await pressSave('#videos');
        await rowShows(/[3-9]\d\d KB of/);
        await pressRow('Pause');
        await pressRow('Remove');
        await rowShows(/^(?!Slow site)/);
        assert.equal(await driver.executeScript('return browser.storage.local.get("unfinished").then((x) => x.unfinished.length)'), 0);
      });
    });

    await step('a link sent from the gallery, to a page with an MKV in it', async () => {
      await driver.get(home);
      await (await button('Add video')).click();
      await fill({ url: `${web.url}/linked` });
      await shot('add');
      await (await button('Save video')).click();
      await text('Sent to the extension');
      await withPopup(() => saved({ title: 'linked', page: '/linked' }));
      // The open gallery hears about it without a reload.
      await driver.wait(until.elementLocated(By.xpath("//h3[text()='linked']")), 8000);
    });

    await step('changing storage on the site reaches the extension, and other sites cannot do that', async () => {
      await driver.get(`${home}#/storage`);
      await (await button('Edit')).click();
      await fill({ name: 'Renamed bucket' });
      await (await button('Save changes')).click();
      await sleep(500);
      const names = () => withPopup(async () => (await inExtension("{ type: 'state', tabId: 0 }")).value.accounts.map((a) => a.name));
      assert.deepEqual(await names(), ['Renamed bucket']);
      await driver.get(`${web.url}/empty`);
      await driver.executeScript('localStorage.setItem("vidvault.accounts", "[]"); dispatchEvent(new Event("vidvault:accounts"))');
      await sleep(300);
      assert.deepEqual(await names(), ['Renamed bucket']);
    });
  }

  if (only !== 'extension') {
    await step('connects a bucket, MEGA and Google Drive', async () => {
      await driver.get(home);
      await text('Your videos, in your own cloud storage');
      await shot('welcome');
      await connectBucket();
      await (await driver.findElement(By.xpath("//div[@class='services']//b[text()='MEGA']"))).click();
      await fill({ email: 'mock@test', password: 'mock' });
      await (await button('Connect MEGA')).click();
      await driver.wait(until.elementLocated(By.xpath("//div[@class='account']//b[text()='MEGA']")), 8000);
      await sleep(300);
      await (await driver.findElement(By.xpath("//div[@class='services']//b[text()='Google Drive']"))).click();
      await fill({ clientId: 'c', clientSecret: 'shh' });
      await shot('connect-google');
      await (await button('Continue to Google')).click();
      await text('Google Drive connected.');
      assert.equal(await driver.getCurrentUrl(), `${home}#/storage`);
      await sleep(800);
      await shot('storage');
    });

    await step('uploads files to each', async () => {
      const list = [['Harbour at dawn, long take', 'mp4', 'My bucket'], ['Workshop, joining two boards without screws', 'webm', 'MEGA'], ['Street concert', 'mkv', 'Google Drive'],
        ['A very long title that keeps going well past two lines on a card to show how it gets cut off at the end', 'mp4', 'Automatic (most free space)']];
      for (const [name, ext, where] of list) {
        const file = path.join(samples, `${name}.${ext}`);
        fs.copyFileSync(path.join(samples, `clip.${ext}`), file);
        await (await button('Add video')).click();
        await driver.findElement(By.css('dialog input[type=file]')).sendKeys(file);
        await driver.findElement(By.xpath(`//dialog//option[text()='${where}']`)).click();
        await (await button('Save video')).click();
        await driver.wait(until.elementLocated(By.xpath(`//a[text()='${name}']`)), 20_000);
      }
      await shot('activity');
      await driver.get(`${home}again.html`);
      const result = await driver.executeAsyncScript('const wait = setInterval(() => { if (!window.again) return; clearInterval(wait); window.again().then(arguments[0], (e) => arguments[0](String(e))); }, 50)');
      assert.equal(result, 'fine');
      await driver.get(home);
      await driver.wait(async () => (await driver.findElements(By.css('.card img[src^=blob]'))).length === 4, 10_000);
      await sleep(400);
      await shot('gallery');
      await driver.manage().window().setRect({ width: 460, height: 860 });
      await sleep(300);
      assert.ok(await driver.executeScript('return document.documentElement.scrollWidth <= innerWidth'), 'page scrolls sideways on a phone');
      await shot('gallery-narrow');
      await driver.manage().window().setRect({ width: 1280, height: 860 });
    });

    const open = async (title) => { await driver.get(home); await (await driver.wait(until.elementLocated(By.xpath(`//a[contains(@class,'card')][.//h3[text()='${title}']]`)), 8000)).click(); return driver.wait(until.elementLocated(By.css('.watch video')), 5000); };
    for (const title of ['Harbour at dawn, long take', 'Workshop, joining two boards without screws', 'Street concert']) {
      await step(`plays and seeks: ${title}`, async () => {
        const played = await driver.executeAsyncScript(`const [v, done] = arguments; v.muted = true;
          const go = () => { v.currentTime = 4; v.onseeked = () => { v.play(); setTimeout(() => done([v.currentTime, v.duration, v.videoWidth]), 800); }; };
          v.readyState ? go() : (v.onloadedmetadata = go);`, await open(title));
        assert.ok(played[0] > 4 && Math.round(played[1]) === 6 && played[2] === 640, String(played));
      });
      await step(`shows frames along the progress bar: ${title}`, async () => {
        const seek = await driver.findElement(By.css('.seek'));
        const { width } = await seek.getRect();
        const pictures = [];
        for (const part of [0.1, 0.9]) {
          await driver.actions().move({ origin: seek, x: Math.round(width * (part - 0.5)), y: 0 }).perform();
          pictures.push(await driver.wait(() => driver.executeScript(`const c = document.querySelector('.preview:not([hidden]) .picture:not(.late) canvas');
            return c && [document.querySelector('.preview span').textContent, c.width, c.height, c.toDataURL()]`), 8000, 'no picture'));
        }
        const [[early, w, h, a], [late, , , b]] = pictures;
        assert.deepEqual([early, late, w, h], ['0:00', '0:05', 208, 117]);
        assert.notEqual(a, b, 'the same picture everywhere');
        assert.ok(await driver.executeScript(`const [p, box] = ['.preview', '.player'].map((q) => document.querySelector(q).getBoundingClientRect());
          return p.width > 200 && p.left >= box.left && p.right <= box.right`), 'the picture is cut off');
        await shot(`frames-${title.slice(0, 6).trim()}`);
        await driver.actions().move({ origin: seek, x: Math.round(width * -0.25), y: 0 }).click().perform();
        await driver.wait(() => driver.executeScript("const t = document.querySelector('.player video').currentTime; return t > 1.2 && t < 3"), 5000, 'the click did not move the video');
      });
    }

    await step('streams after a forced reload too', async () => {
      await open('Workshop, joining two boards without screws');
      await driver.navigate().refresh();
      const src = await driver.wait(() => driver.executeScript("return document.querySelector('.watch video')?.currentSrc"), 8000, 'not loaded');
      assert.match(src, /\/play\//, 'fetched the whole video first');
    });

    await step('a video without preview pictures gets them while it plays', async () => {
      const film = [...s3.objects.keys()].find((k) => k.includes('Harbour at dawn'));
      const key = `vidvault/${/\[\w{10}\]/.exec(film)[0]}.frames.jpg`;
      const was = s3.objects.get(key).data.length;
      s3.objects.delete(key);
      await driver.get(home);
      await driver.executeAsyncScript("caches.delete('vidvault-thumbs').then(arguments[0])"); // the site also remembers pictures
      await driver.navigate().refresh();
      const player = await open('Harbour at dawn, long take');
      await driver.executeScript('arguments[0].muted = true; arguments[0].play()', player);
      await driver.wait(() => s3.objects.has(key), 10_000, 'none stored');
      assert.ok(Math.abs(s3.objects.get(key).data.length / was - 1) < 0.2, `${s3.objects.get(key).data.length} instead of ${was}`);
    });

    await step('cuts a section out, skips it while playing, and saves the rest', async () => {
      const name = 'Harbour at dawn, long take';
      const player = await open(name);
      await driver.wait(() => driver.executeScript('return arguments[0].readyState > 1', player), 8000);
      await driver.executeScript('arguments[0].muted = true; arguments[0].pause(); arguments[0].currentTime = 1', player);
      await (await button('Cut')).click();
      await (await button('Remove a section')).click();
      const edges = () => driver.executeScript("return [...document.querySelectorAll('.cut input')].map((i) => i.value)");
      const write = async (i, value) => { const el = (await driver.findElements(By.css('.cut input')))[i]; await driver.executeScript('arguments[0].select()', el); await el.sendKeys(value, Key.ENTER); };
      await driver.wait(async () => (await edges()).length === 2, 5000);
      assert.equal((await edges())[0], '0:01.0');
      await write(1, '0:03.9');
      await driver.wait(async () => (await edges())[1] === '0:04.0', 5000, 'the end did not move to a complete frame');
      await text('0:03.0 removed. 0:03.0 stays');
      // Dragging the start handle to the right removes less.
      const strip = await (await driver.findElement(By.css('.strip'))).getRect();
      await driver.actions().move({ origin: await driver.findElement(By.css('.handle.start')) }).press().move({ origin: 'pointer', x: Math.round(strip.width / 6), y: 0, duration: 200 }).perform();
      assert.ok(await driver.wait(() => driver.executeScript("return !!document.querySelector('.strip .preview:not([hidden]) canvas')"), 3000));
      await shot('cutting');
      await driver.actions().release().perform();
      await driver.wait(async () => /^0:0(1\.9|2\.[01])$/.test((await edges())[0]), 5000, 'the handle did not move the start');
      await write(0, '1');
      await driver.wait(async () => (await edges())[0] === '0:01.0', 5000);
      const seen = await driver.executeAsyncScript(`const [v, done] = arguments; const seen = []; v.currentTime = 0.3; v.addEventListener('seeked', () => { v.play();
        const t = setInterval(() => { seen.push(v.currentTime); if (v.currentTime > 4.3 || seen.length > 100) { clearInterval(t); v.pause(); done(seen); } }, 40); }, { once: true });`, player);
      assert.ok(seen.at(-1) > 4.3 && !seen.some((t) => t > 1.35 && t < 3.95), `played ${seen.map((t) => t.toFixed(1))}`);
      await (await button('Save cut video')).click();
      await shot('cut-save');
      await (await button('Save video')).click();
      await driver.get(`${home}#/activity`);
      await driver.wait(until.elementLocated(By.xpath(`//a[text()='${name} (cut)']`)), 20_000);
      const cut = await open(`${name} (cut)`);
      await driver.wait(() => driver.executeScript('return arguments[0].readyState > 1', cut), 8000);
      const length = await driver.executeScript('return arguments[0].duration', cut);
      assert.ok(Math.abs(length - 3) < 0.15, `${length} seconds`);
      await driver.get(home);
      assert.equal((await driver.findElements(By.css('.card'))).length, 5, 'the original is gone');
      // Again, this time in place of the cut one.
      await open(`${name} (cut)`);
      await driver.wait(() => driver.executeScript("return document.querySelector('.watch video').readyState > 1"), 8000);
      await driver.executeScript("const v = document.querySelector('.watch video'); v.pause(); v.currentTime = 0");
      await (await button('Cut')).click();
      await (await button('Remove a section')).click();
      await driver.wait(async () => (await edges()).length === 2, 5000);
      await (await button('Save cut video')).click();
      await driver.findElement(By.xpath("//dialog//option[starts-with(text(),'Delete it')]")).click();
      await fill({ title: 'Shorter' });
      await (await button('Save video')).click();
      await driver.get(`${home}#/activity`);
      await driver.wait(until.elementLocated(By.xpath("//a[text()='Shorter']")), 20_000);
      await driver.get(home);
      await driver.wait(async () => { const all = await driver.executeScript("return [...document.querySelectorAll('.card h3')].map((e) => e.textContent)"); return all.length === 5 && all.includes('Shorter') && !all.includes(`${name} (cut)`); }, 8000);
      await driver.findElement(By.xpath("//a[contains(@class,'card')][.//h3[text()='Shorter']]")).click();
      await (await button('Delete')).click();
      await (await button('Delete video')).click();
      await driver.wait(async () => (await driver.findElements(By.css('.card'))).length === 4, 8000);
    });

    await step('saves several sections, apart or as one video', async () => {
      const name = 'Harbour at dawn, long take';
      const js = (code, ...args) => driver.executeScript(code, ...args);
      const edges = () => js("return [...document.querySelectorAll('.cut input')].map((i) => i.value)");
      const become = async (...wanted) => driver.wait(async () => String(await edges()) === String(wanted), 5000).catch(async () => { throw new Error(`wanted ${wanted}, saw ${await edges()}`); });
      const write = async (i, value) => { const el = (await driver.findElements(By.css('.cut input')))[i]; await js('arguments[0].select()', el); await el.sendKeys(value, Key.ENTER); };
      const titles = () => js("return [...document.querySelectorAll('.card h3')].map((e) => e.textContent)");
      const edit = async (title) => {
        const player = await open(title);
        await driver.wait(() => js('return arguments[0].readyState > 1', player), 8000);
        await js('arguments[0].muted = true; arguments[0].pause(); arguments[0].currentTime = 0', player);
        await (await button('Cut')).click();
        return player;
      };
      const lengthOf = async (title) => { const v = await open(title); await driver.wait(() => js('return arguments[0].readyState > 0', v), 8000); return js('return arguments[0].duration', v); };
      const finished = async (...all) => { await driver.get(`${home}#/activity`); for (const t of all) await driver.wait(until.elementLocated(By.xpath(`//a[text()='${t}']`)), 20_000, `${t} was not saved`); await driver.get(home); };

      // Removing two sections at once.
      let player = await edit(name);
      await (await button('Remove a section')).click();
      await become('0:00.0', '0:02.0');
      await js('arguments[0].currentTime = 3', player);
      await (await button('Remove another section')).click();
      await become('0:00.0', '0:02.0', '0:03.0', '0:04.0');
      await text('0:03.0 removed. 0:03.0 stays');

      // The same two as sections to save: now the start moves to a complete frame, and the end goes anywhere.
      await (await button('Save sections')).click();
      await become('0:00.0', '0:02.0', '0:02.0', '0:04.0');
      await write(3, '4.5');
      await become('0:00.0', '0:02.0', '0:02.0', '0:04.5');
      await driver.findElement(By.css('.mark:last-child .handle.end')).sendKeys(Key.ARROW_RIGHT);
      await become('0:00.0', '0:02.0', '0:02.0', '0:05.0');
      await driver.switchTo().activeElement().sendKeys(Key.ARROW_LEFT);
      await become('0:00.0', '0:02.0', '0:02.0', '0:04.5');
      await text('2 sections, 0:04.5 together');
      await (await driver.findElements(By.xpath("//button[text()='Play this section']")))[1].click();
      await driver.wait(() => js('return !arguments[0].paused', player), 3000);
      await driver.wait(() => js('return arguments[0].paused', player), 8000);
      const at = await js('return arguments[0].currentTime', player);
      assert.ok(at >= 4.5 && at < 4.9, `stopped at ${at}`);
      await js("document.querySelector('.cutter').scrollIntoView()");
      await shot('sections');
      await (await button('Save 2 sections')).click();
      await text(`“${name} (0:00 to 0:02)”`);
      await shot('sections-save');
      await driver.findElement(By.css('dialog .main')).click();
      const apart = [`${name} (0:00 to 0:02)`, `${name} (0:02 to 0:05)`];
      await finished(...apart);
      assert.ok(Math.abs(await lengthOf(apart[0]) - 2) < 0.15);
      assert.ok(Math.abs(await lengthOf(apart[1]) - 2.5) < 0.15);
      await driver.get(home);
      assert.equal((await titles()).length, 6);

      // Joined into one, then that one split again and deleted once both halves are stored.
      player = await edit(name);
      await (await button('Save sections')).click();
      await (await button('Mark a section')).click();
      await become('0:00.0', '0:02.0');
      await js('arguments[0].currentTime = 4', player);
      await (await button('Mark another section')).click();
      await become('0:00.0', '0:02.0', '0:04.0', '0:06.0');
      await (await button('Save 2 sections')).click();
      await driver.findElement(By.xpath("//dialog//option[starts-with(text(),'One video')]")).click();
      assert.equal(await driver.findElement(By.css('dialog [name=title]')).getAttribute('value'), `${name} (cut)`);
      await driver.findElement(By.css('dialog .main')).click();
      await finished(`${name} (cut)`);
      assert.ok(Math.abs(await lengthOf(`${name} (cut)`) - 4) < 0.15);
      await driver.get(home);
      player = await edit(`${name} (cut)`);
      await (await button('Save sections')).click();
      await (await button('Mark a section')).click();
      await become('0:00.0', '0:02.0');
      await js('arguments[0].currentTime = 2', player);
      await (await button('Mark another section')).click();
      await driver.wait(async () => (await edges()).length === 4, 5000);
      await (await button('Save 2 sections')).click();
      await driver.findElement(By.xpath("//dialog//option[starts-with(text(),'Delete it')]")).click();
      await fill({ title: 'Half' });
      await driver.findElement(By.css('dialog .main')).click();
      await finished('Half (0:00 to 0:02)', 'Half (0:02 to 0:04)');
      await driver.wait(async () => { const all = await titles(); return all.length === 8 && !all.includes(`${name} (cut)`); }, 8000).catch(async () => { throw new Error(`gallery shows ${await titles()}`); });
      for (const [i, title] of [...apart, 'Half (0:00 to 0:02)', 'Half (0:02 to 0:04)'].entries()) {
        await open(title);
        await (await button('Delete')).click();
        await (await button('Delete video')).click();
        await driver.wait(async () => (await titles()).length === 7 - i, 8000);
      }
    });

    await step('edits, copies, falls back to the copy, downloads, searches and deletes', async () => {
      await open('Street concert');
      await (await button('Edit details')).click();
      await fill({ title: 'Renamed', tags: 'Demo, clips' });
      await (await button('Save details')).click();
      await driver.wait(until.elementLocated(By.xpath("//h1[text()='Renamed']")), 8000);
      await (await button('Copy or move')).click();
      await driver.findElement(By.xpath("//dialog//option[text()='MEGA']")).click();
      await (await button('Start copying')).click();
      await driver.wait(async () => (await driver.findElements(By.css('.side section:first-child .line'))).length === 2, 15_000);
      await sleep(300);
      await shot('video');
      // Lose the first copy behind the site's back: playback must move to the other one.
      for (const [id, f] of google.files) if (f.name?.includes('Street concert')) f.data = Buffer.alloc(0), google.files.set(id, f);
      const player = await open('Renamed');
      await driver.wait(() => driver.executeScript('return arguments[0].videoWidth', player), 15_000);
      await (await button('Download')).click();
      await driver.wait(() => fs.readdirSync(downloads).some((f) => f === 'Renamed.mp4' && fs.statSync(path.join(downloads, f)).size > 1e6), 15_000);
      await driver.findElement(By.css('.search')).sendKeys('demo');
      await driver.wait(async () => (await driver.findElements(By.css('.card'))).length === 1, 5000);
      await driver.findElement(By.css('.card')).click();
      await (await button('Delete')).click();
      await (await button('Delete video')).click();
      await text('Nothing matches');
      assert.ok(![...google.files.values()].some((f) => f.name?.includes('Street concert')), 'still on Drive');
    });

    await step('moves to another device with a transfer code', async () => {
      await driver.get(`${home}#/storage`);
      await (await button('Use on another device')).click();
      await fill({ passphrase: 'correct horse battery' });
      await (await button('Create code')).click();
      const code = await (await driver.wait(until.elementLocated(By.id('transfer-code')), 10_000)).getText();
      assert.ok(!code.includes('good-secret'));
      await driver.executeScript('localStorage.clear()');
      await driver.navigate().refresh();
      await driver.get(home);
      await driver.navigate().refresh();
      await (await button('I have a transfer code')).click();
      await fill({ code, passphrase: 'wrong' });
      await (await button('Connect')).click();
      await text('not right');
      await fill({ passphrase: 'correct horse battery' });
      await (await button('Connect')).click();
      await driver.wait(async () => (await driver.findElements(By.css('.card'))).length === 3, 10_000);
      await driver.get(`${home}#/extension`);
      await sleep(300);
      await shot('extension');
    });

    await step('storage that is down is reported, and its videos stay listed', async () => {
      s3.close();
      await driver.get(home);
      await driver.navigate().refresh();
      await text('could not be reached');
      assert.equal((await driver.findElements(By.css('.card'))).length, 3);
      await shot('down');
    });
  }
} finally {
  await driver.quit();
  for (const c of [web, site, mega, google, s3]) c.close();
}
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);

import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomId } from './crypto.js';
import { download } from './downloader.js';
import { makePlayable, makeThumbnail } from './media.js';
import { remoteName } from './storage/index.js';

const OPEN_TIMEOUT = 15_000;

export function createJobs({ db, vault, config, storages, log }) {
  const running = new Map(); // job id -> { controller, stage, progress }
  let stopped = false;

  const dirOf = (id) => path.join(config.tmpDir, `job-${id}`);

  function setStatus(id, status, error = null) {
    db.run('UPDATE jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?', status, error, Date.now(), id);
  }

  function view(row) {
    const live = running.get(row.id);
    return {
      id: row.id, kind: row.kind, title: row.title, status: row.status, error: row.error, videoId: row.video_id,
      stage: live?.stage ?? '', progress: live?.progress ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  function add(kind, title, params, videoId = null) {
    const id = randomId();
    const now = Date.now();
    db.run('INSERT INTO jobs (id, kind, title, params, status, video_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, kind, title, vault.seal(params), 'queued', videoId, now, now);
    pump();
    return view(db.get('SELECT * FROM jobs WHERE id = ?', id));
  }

  function pump() {
    while (!stopped && running.size < config.concurrency) {
      const row = db.get("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1");
      if (!row) return;
      const live = { controller: new AbortController(), stage: 'Starting', progress: null };
      running.set(row.id, live);
      setStatus(row.id, 'running');
      live.done = execute(row, live).finally(() => { running.delete(row.id); pump(); });
    }
  }

  async function execute(row, live) {
    const { signal } = live.controller;
    const report = (stage, progress) => { live.stage = stage; live.progress = progress; };
    try {
      const params = vault.open(row.params);
      await (row.kind === 'copy' ? copyJob(row, params, signal, report) : importJob(row, params, signal, report));
      await fs.promises.rm(dirOf(row.id), { recursive: true, force: true });
      if (params.uploadPath) await fs.promises.rm(params.uploadPath, { force: true });
      // Site cookies are only kept for as long as the download needs them.
      db.run('UPDATE jobs SET params = ? WHERE id = ?', vault.seal({}), row.id);
      setStatus(row.id, 'done');
    } catch (err) {
      if (stopped) return; // resumed on next start
      if (!signal.aborted) log.warn({ job: row.id, err: err.message }, 'job failed');
      setStatus(row.id, signal.aborted ? 'cancelled' : 'error', signal.aborted ? null : err.message);
      await fs.promises.rm(dirOf(row.id), { recursive: true, force: true });
    }
  }

  async function importJob(row, params, signal, report) {
    const dir = dirOf(row.id);
    let source;
    if (params.uploadPath) {
      await fs.promises.mkdir(dir, { recursive: true });
      source = { filePath: params.uploadPath, info: {} };
    } else {
      source = await download({ ...params, dir, signal, report, config });
    }
    report('Checking the file', null);
    const media = await makePlayable(source.filePath, dir, config, { signal, report });
    const { size } = await fs.promises.stat(media.filePath);
    const title = (params.title || source.info.title || params.pageTitle || titleFromUrl(params.pageUrl ?? params.candidates?.[0]?.url) || 'Untitled video').slice(0, 300);
    db.run('UPDATE jobs SET title = ? WHERE id = ?', title, row.id);

    const videoId = randomId();
    const thumbnail = path.join(config.thumbDir, `${videoId}.jpg`);
    await makeThumbnail({ filePath: media.filePath, sourceImage: source.info.thumbPath, duration: media.duration, output: thumbnail, config, signal });

    let copy;
    try {
      copy = await storeSomewhere(params.accountId, { ...media, size, name: remoteName(title, media.ext) }, videoId, signal, report);
    } catch (err) {
      await fs.promises.rm(thumbnail, { force: true });
      throw err;
    }
    db.run(`INSERT INTO videos (id, title, description, page_url, site, tags, duration, width, height, size, mime, ext, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      videoId, title, source.info.description ?? '', params.pageUrl ?? null, siteOf(params.pageUrl), JSON.stringify(params.tags ?? []),
      media.duration, media.width, media.height, size, media.mime, media.ext, Date.now());
    saveCopy(copy);
    db.run('UPDATE jobs SET video_id = ? WHERE id = ?', videoId, row.id);
  }

  async function storeSomewhere(accountId, file, videoId, signal, report) {
    const accounts = await storages.rank(accountId, file.size);
    let failure;
    for (const id of accounts) {
      signal.throwIfAborted();
      const { name } = db.get('SELECT name FROM accounts WHERE id = ?', id);
      const stage = `Uploading to ${name}`;
      report(stage, 0);
      try {
        return await storages.store(id, { ...file, signal, onProgress: (sent) => report(stage, Math.min(1, sent / file.size)) }, videoId);
      } catch (err) {
        if (signal.aborted) throw err;
        log.warn({ account: name, err: err.message }, 'upload failed, trying the next account');
        failure = new Error(`${name}: ${err.message}`);
      }
    }
    throw failure;
  }

  function saveCopy(copy) {
    db.run('INSERT INTO copies (id, video_id, account_id, remote_id, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      copy.id, copy.videoId, copy.accountId, copy.remoteId, copy.size, Date.now());
  }

  async function copyJob(row, params, signal, report) {
    const video = db.get('SELECT * FROM videos WHERE id = ?', row.video_id);
    if (!video) throw new Error('The video was deleted.');
    const dir = dirOf(row.id);
    await fs.promises.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `video.${video.ext}`);
    const { stream } = await openVideo(video, { start: 0, end: video.size - 1, signal });
    let received = 0;
    stream.on('data', (chunk) => report('Reading the original', (received += chunk.length) / video.size));
    await pipeline(stream, fs.createWriteStream(filePath), { signal });
    if (received !== video.size) throw new Error('The original could not be read completely.');
    const copy = await storeSomewhere(params.accountId, {
      filePath, size: video.size, mime: video.mime, name: remoteName(video.title, video.ext),
    }, video.id, signal, report);
    if (!db.get('SELECT id FROM videos WHERE id = ?', video.id)) {
      await storages.erase({ account_id: copy.accountId, remote_id: copy.remoteId }).catch(() => {});
      throw new Error('The video was deleted while it was being copied.');
    }
    saveCopy(copy);
    const old = params.moveFrom && db.get('SELECT * FROM copies WHERE id = ? AND video_id = ?', params.moveFrom, video.id);
    if (old) {
      report('Removing the original', null);
      await storages.erase(old);
      db.run('DELETE FROM copies WHERE id = ?', old.id);
    }
  }

  async function openWithin(ms, copy, range) {
    const attempt = new AbortController();
    const signal = range.signal ? AbortSignal.any([range.signal, attempt.signal]) : attempt.signal;
    let timer;
    const opening = storages.driver(copy.account_id).open(copy.remote_id, { ...range, signal });
    try {
      return await Promise.race([opening, new Promise((_, reject) => {
        timer = setTimeout(() => { reject(new Error('This service is not answering.')); attempt.abort(); }, ms);
      })]);
    } catch (err) {
      opening.then((stream) => stream.destroy(), () => {});
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Opens the first copy that answers, so one unavailable service doesn't stop playback. */
  async function openVideo(video, range) {
    const copies = db.all(`SELECT copies.* FROM copies JOIN accounts ON accounts.id = copies.account_id
      WHERE video_id = ? ORDER BY accounts.type = 'local' DESC, copies.created_at`, video.id);
    let failure = new Error('No copy of this video is available.');
    for (const copy of copies) {
      try {
        return { copy, stream: await openWithin(OPEN_TIMEOUT, copy, range) };
      } catch (err) {
        if (range.signal?.aborted) throw err;
        log.warn({ video: video.id, account: copy.account_id, err: err.message }, 'copy unavailable');
        failure = err;
      }
    }
    throw Object.assign(new Error(failure.message), { statusCode: 502 });
  }

  function start() {
    db.run("UPDATE jobs SET status = 'queued' WHERE status = 'running'");
    const live = new Set(db.all("SELECT id FROM jobs WHERE status = 'queued'").map((j) => `job-${j.id}`));
    for (const name of fs.readdirSync(config.tmpDir)) {
      if (name.startsWith('job-') && !live.has(name)) fs.rmSync(path.join(config.tmpDir, name), { recursive: true, force: true });
      // Abandoned uploads are cleared after a day; failed ones stay until then so "Try again" works.
      if (name.startsWith('upload-') && fs.statSync(path.join(config.tmpDir, name)).mtimeMs < Date.now() - 86_400_000) {
        fs.rmSync(path.join(config.tmpDir, name), { force: true });
      }
    }
    pump();
  }

  return {
    add, start, openVideo,
    list: () => db.all('SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT 100').map(view),
    get: (id) => { const row = db.get('SELECT * FROM jobs WHERE id = ?', id); return row && view(row); },
    retry(id) {
      const { changes } = db.run("UPDATE jobs SET status = 'queued', error = NULL, updated_at = ? WHERE id = ? AND status IN ('error', 'cancelled')", Date.now(), id);
      pump();
      return changes > 0;
    },
    cancel(id) {
      if (running.has(id)) { running.get(id).controller.abort(); return; }
      db.run("UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'queued'", Date.now(), id);
    },
    clear() {
      for (const row of db.all("SELECT * FROM jobs WHERE status IN ('done', 'error', 'cancelled')")) {
        const { uploadPath } = vault.open(row.params);
        if (uploadPath) fs.rmSync(uploadPath, { force: true });
        db.run('DELETE FROM jobs WHERE id = ?', row.id);
      }
    },
    async stop() {
      stopped = true;
      const live = [...running.values()];
      for (const job of live) job.controller.abort();
      await Promise.allSettled(live.map((job) => job.done));
    },
  };
}

export function siteOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

function titleFromUrl(url) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '');
    return name.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[-_+]+/g, ' ').trim() || new URL(url).hostname;
  } catch { return null; }
}

import { randomId } from './util.js';

/** Runs long tasks two at a time and keeps what the person needs to see about each. */
export function createQueue({ onChange = () => {}, onFinish = () => {} } = {}) {
  const jobs = [];
  const start = () => {
    const running = jobs.filter((j) => j.status === 'running').length;
    for (const job of jobs.filter((j) => j.status === 'queued').slice(0, Math.max(0, 2 - running))) run(job);
  };
  async function run(job) {
    const controller = new AbortController();
    Object.assign(job, { status: 'running', stage: 'Starting', progress: null, error: null, controller });
    onChange();
    try {
      job.video = await job.task({ signal: controller.signal, onStage: (stage, progress = null) => { Object.assign(job, { stage, progress }); onChange(); } });
      job.status = 'done';
    } catch (err) {
      Object.assign(job, controller.signal.aborted ? { status: 'cancelled' } : { status: 'error', error: err?.message || 'Something went wrong.' });
    }
    job.updatedAt = Date.now();
    onChange();
    if (job.status !== 'cancelled') onFinish(job);
    start();
  }
  const find = (id) => jobs.find((j) => j.id === id);
  return {
    add(title, kind, task) {
      const job = { id: randomId(), title, kind, task, status: 'queued', updatedAt: Date.now() };
      jobs.unshift(job);
      onChange();
      start();
      return job.id;
    },
    list: () => jobs.map(({ task, controller, video, ...job }) => ({ ...job, videoId: video?.id ?? null })),
    active: () => jobs.filter((j) => ['queued', 'running'].includes(j.status)).length,
    cancel(id) {
      const job = find(id);
      if (job?.status === 'running') job.controller.abort(new Error('Cancelled'));
      else if (job?.status === 'queued') { job.status = 'cancelled'; onChange(); }
    },
    retry(id) {
      const job = find(id);
      if (['error', 'cancelled'].includes(job?.status)) { job.status = 'queued'; onChange(); start(); }
    },
    clear() {
      jobs.splice(0, jobs.length, ...jobs.filter((j) => ['queued', 'running'].includes(j.status)));
      onChange();
    },
  };
}

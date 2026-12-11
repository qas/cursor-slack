import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { CronExpressionParser } from 'cron-parser';

const MAX_TIMER_DELAY = 2_147_483_647;

export function nextCronTime(expression, fromMs, tz) {
  if (typeof expression !== 'string' || /[\n\r]/.test(expression)) throw new Error('cron schedule is invalid');
  const cron = expression.trim().replaceAll(/\s+/g, ' ');
  if (!cron || cron.replaceAll(/THU/gi, '').includes('H')) throw new Error('cron schedule is invalid');
  try {
    const interval = CronExpressionParser.parse(cron, {
      currentDate: new Date(fromMs),
      ...(tz ? { tz } : {}),
    });
    const nextAt = interval.next().toDate().getTime();
    if (!Number.isFinite(nextAt)) throw new Error('cron schedule is invalid');
    return { cron, nextAt };
  } catch (error) {
    if (error instanceof Error && error.message === 'cron schedule is invalid') throw error;
    throw new Error('cron schedule is invalid');
  }
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function scheduleCommand(execPath, scheduleCli) {
  return `${shellQuote(execPath)} ${shellQuote(scheduleCli)}`;
}

export function submitAt({ timespec, command }) {
  return new Promise((resolve, reject) => {
    const child = spawn('at', timespec, { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    const collect = (chunk) => { output += chunk; };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', () => reject(new Error('at could not be started')));
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(output.trim() || 'at failed'));
      const match = output.match(/job (\d+) at ([^\n]+)/);
      if (!match) return reject(new Error('at returned no job id'));
      resolve({ id: match[1], time: match[2].trim() });
    });
    child.stdin.end(`${command}\n`);
  });
}

export function removeAt(atJobId) {
  if (!/^\d+$/.test(atJobId)) return Promise.resolve();
  return new Promise((resolve) => {
    const child = spawn('atrm', [atJobId], { stdio: 'ignore' });
    child.once('error', () => resolve());
    child.once('close', () => resolve());
  });
}

function readAtOutput() {
  return new Promise((resolve, reject) => {
    const child = spawn('atq', { stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.once('error', () => reject(new Error('atq could not be started')));
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error('atq failed'));
      resolve(output);
    });
  });
}

export async function readAtQueue() {
  const ids = new Set();
  for (const line of (await readAtOutput()).split('\n')) {
    const id = line.trim().split(/\s+/)[0];
    if (/^\d+$/.test(id)) ids.add(id);
  }
  return ids;
}

export async function readAtTimes() {
  const times = new Map();
  for (const line of (await readAtOutput()).split('\n')) {
    const match = line.match(/^(\d+)\t(.+) [a-z] \S+$/);
    if (match) times.set(match[1], match[2]);
  }
  return times;
}

async function prepareSocket(socketPath) {
  await fs.mkdir(path.dirname(socketPath), { recursive: true });
  const live = await new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    const finish = (isLive) => {
      probe.removeAllListeners();
      probe.destroy();
      resolve(isLive);
    };
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
  if (live) throw new Error('schedule socket is already in use');
  await fs.rm(socketPath, { force: true });
}

export function createScheduler({
  sessions,
  scheduleCli,
  socketPath,
  execPath = process.execPath,
  submitAtJob = submitAt,
  removeAtJob = removeAt,
  listAtIds = readAtQueue,
  listAtTimes = readAtTimes,
  now = Date.now,
  scheduleTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const tokens = new Map();
  let started = false;
  let onDue = () => {};
  let timer = null;
  let chain = Promise.resolve();
  function contextFor(token) {
    const context = tokens.get(token);
    if (!context) throw new Error('schedule token is not active');
    return context;
  }
  function timespecFor(when) {
    const timespec = typeof when === 'string' ? when.trim().split(/\s+/).filter(Boolean) : [];
    if (timespec.length === 0 || /[\n\r]/.test(when)) throw new Error('schedule time is invalid');
    return timespec;
  }
  function withoutId(job, changes = {}, omit = []) {
    const { id, ...stored } = { ...job, ...changes };
    for (const key of omit) delete stored[key];
    return stored;
  }
  function arm() {
    chain = chain.then(() => pump(), () => pump());
    return chain;
  }
  async function pump() {
    if (!started) return;
    if (timer) clearTimer(timer);
    timer = null;
    const due = [];
    for (const job of sessions.listJobs()) {
      if (!job.cron || job.status !== 'pending' || typeof job.nextAt !== 'number' || job.nextAt > now()) continue;
      const claimed = await sessions.claimJob(job.id);
      if (claimed) due.push(claimed);
    }
    for (const job of due) onDue(job);
    if (!started) return;
    const nextAt = sessions.listJobs().reduce((soonest, job) => {
      if (!job.cron || job.status !== 'pending' || typeof job.nextAt !== 'number' || job.nextAt <= now()) return soonest;
      return Math.min(soonest, job.nextAt);
    }, Infinity);
    if (nextAt === Infinity) return;
    timer = scheduleTimer(() => arm(), Math.min(nextAt - now(), MAX_TIMER_DELAY));
  }
  function ownPending(token, jobId) {
    const context = contextFor(token);
    const job = sessions.getJob(jobId);
    if (!job || job.threadKey !== context.threadKey) throw new Error('schedule job was not found');
    if (job.status !== 'pending') throw new Error('schedule job is not pending');
    return job;
  }
  return {
    registerToken(token, context) {
      tokens.set(token, context);
    },
    revokeToken(token) {
      tokens.delete(token);
    },
    async schedule({ token, when, prompt, cron }) {
      const context = contextFor(token);
      const text = typeof prompt === 'string' ? prompt.trim() : '';
      const hasWhen = typeof when === 'string' && when.trim().length > 0;
      const hasCron = typeof cron === 'string' && cron.trim().length > 0;
      if (!text) throw new Error('schedule prompt is required');
      if (hasWhen === hasCron) throw new Error('schedule one time or one cron');
      const jobId = randomUUID();
      if (hasCron) {
        const next = nextCronTime(cron, now());
        await sessions.saveJob(jobId, {
          threadKey: context.threadKey,
          channel: context.channel,
          threadTs: context.threadTs ?? null,
          chatId: context.chatId,
          prompt: text,
          atJobId: '',
          cron: next.cron,
          nextAt: next.nextAt,
          status: 'pending',
        });
        await arm();
        return { jobId, cron: next.cron, nextAt: next.nextAt };
      }
      const timespec = timespecFor(when);
      const command = `${scheduleCommand(execPath, scheduleCli)} --wake ${shellQuote(jobId)} --socket ${shellQuote(socketPath)}`;
      const atJob = await submitAtJob({ timespec, command });
      try {
        await sessions.saveJob(jobId, {
          threadKey: context.threadKey,
          channel: context.channel,
          threadTs: context.threadTs ?? null,
          chatId: context.chatId,
          prompt: text,
          atJobId: atJob.id,
          status: 'pending',
        });
      } catch (error) {
        await removeAtJob(atJob.id);
        throw error;
      }
      return { jobId, atTime: atJob.time };
    },
    async list(token) {
      const context = contextFor(token);
      const times = await listAtTimes();
      return {
        jobs: sessions.listJobs()
          .filter((job) => job.threadKey === context.threadKey && (job.status === 'pending' || job.status === 'firing'))
          .map((job) => ({
            jobId: job.id,
            status: job.status,
            atTime: job.cron ? null : (times.get(job.atJobId) ?? null),
            cron: job.cron ?? null,
            nextAt: job.cron ? job.nextAt : null,
            prompt: job.prompt,
          })),
      };
    },
    async cancel({ token, jobId }) {
      const job = ownPending(token, jobId);
      await removeAtJob(job.atJobId);
      await sessions.cancelJob(job.id);
      await arm();
      return { jobId: job.id, status: 'cancelled' };
    },
    async update({ token, jobId, when, prompt, cron }) {
      const job = ownPending(token, jobId);
      const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : job.prompt;
      const changesTime = typeof when === 'string' && when.trim().length > 0;
      const changesCron = typeof cron === 'string' && cron.trim().length > 0;
      if (changesTime && changesCron) throw new Error('schedule one time or one cron');
      if (!changesTime && !changesCron && text === job.prompt) throw new Error('schedule update needs a time or a prompt');
      if (changesCron) {
        const next = nextCronTime(cron, now());
        const current = sessions.getJob(job.id);
        if (!current || current.threadKey !== job.threadKey || current.atJobId !== job.atJobId || current.cron !== job.cron) {
          throw new Error('schedule job was not found');
        }
        if (current.status !== 'pending') throw new Error('schedule job is not pending');
        await sessions.saveJob(job.id, withoutId(current, {
          prompt: text,
          atJobId: '',
          cron: next.cron,
          nextAt: next.nextAt,
          status: 'pending',
        }));
        if (current.atJobId) await removeAtJob(current.atJobId);
        await arm();
        return { jobId: job.id, cron: next.cron, nextAt: next.nextAt };
      }
      if (!changesTime) {
        await sessions.saveJob(job.id, withoutId(job, { prompt: text }));
        return job.cron
          ? { jobId: job.id, cron: job.cron, nextAt: job.nextAt }
          : { jobId: job.id, atTime: (await listAtTimes()).get(job.atJobId) ?? null };
      }
      const timespec = timespecFor(when);
      const command = `${scheduleCommand(execPath, scheduleCli)} --wake ${shellQuote(job.id)} --socket ${shellQuote(socketPath)}`;
      const atJob = await submitAtJob({ timespec, command });
      const current = sessions.getJob(job.id);
      if (!current || current.threadKey !== job.threadKey || current.atJobId !== job.atJobId) {
        await removeAtJob(atJob.id);
        throw new Error('schedule job was not found');
      }
      if (current.status !== 'pending') {
        await removeAtJob(atJob.id);
        throw new Error('schedule job is not pending');
      }
      try {
        await sessions.saveJob(job.id, withoutId(current, { prompt: text, atJobId: atJob.id, status: 'pending' }, ['cron', 'nextAt']));
      } catch (error) {
        await removeAtJob(atJob.id);
        throw error;
      }
      await removeAtJob(current.atJobId);
      await arm();
      return { jobId: job.id, atTime: atJob.time };
    },
    start(deliver) {
      onDue = deliver;
      started = true;
      return arm();
    },
    stop() {
      started = false;
      if (timer) clearTimer(timer);
      timer = null;
    },
    async finish(jobId) {
      const job = sessions.getJob(jobId);
      if (!job || job.status !== 'firing') return;
      if (!job.cron) {
        await sessions.finishJob(jobId);
        return;
      }
      const next = nextCronTime(job.cron, now());
      const rearmed = await sessions.rearmJob(jobId, next.nextAt);
      if (rearmed) await arm();
    },
    claim(jobId) {
      return sessions.claimJob(jobId);
    },
    async cancelThread(threadKey) {
      const jobs = sessions.listJobs().filter((job) => job.threadKey === threadKey && (job.status === 'pending' || job.status === 'firing'));
      for (const job of jobs) {
        await removeAtJob(job.atJobId);
        await sessions.cancelJob(job.id);
      }
      await arm();
      return jobs.length;
    },
    async recover() {
      const queued = await listAtIds();
      const due = [];
      for (const job of sessions.listJobs()) {
        if (job.cron) {
          if (job.status === 'firing') due.push(job);
          continue;
        }
        if (job.status === 'pending' && queued.has(job.atJobId)) continue;
        if (job.status === 'pending') {
          const claimed = await sessions.claimJob(job.id);
          if (claimed) due.push(claimed);
          continue;
        }
        if (job.status === 'firing') due.push(job);
      }
      return due;
    },
  };
}

export async function listenForSchedule(socketPath, onRequest) {
  await prepareSocket(socketPath);
  const server = net.createServer({ allowHalfOpen: true }, (connection) => {
    let buffer = '';
    let replied = false;
    const reply = (payload) => {
      if (replied) return;
      replied = true;
      connection.end(`${JSON.stringify(payload)}\n`);
    };
    connection.setEncoding('utf8');
    connection.on('data', (chunk) => {
      if (replied) return;
      buffer += chunk;
      if (buffer.length > 1_000_000) {
        reply({ ok: false, error: 'schedule request is too large' });
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      let message;
      try {
        message = JSON.parse(buffer.slice(0, newline));
      } catch {
        reply({ ok: false, error: 'schedule request is invalid' });
        return;
      }
      Promise.resolve(onRequest(message)).then(
        (result) => reply({ ok: true, ...result }),
        (error) => reply({ ok: false, error: error instanceof Error ? error.message : 'schedule failed' }),
      );
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  await fs.chmod(socketPath, 0o600);
  return {
    async close() {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      await fs.rm(socketPath, { force: true });
    },
  };
}

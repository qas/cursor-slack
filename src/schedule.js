import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { CronExpressionParser } from 'cron-parser';

const MAX_TIMER_DELAY = 2_147_483_647;
const ABSOLUTE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

export function scheduleCommand(execPath, scheduleCli) {
  return `${shellQuote(execPath)} ${shellQuote(scheduleCli)}`;
}

export function parseAbsoluteTime(value) {
  if (typeof value !== 'string') throw new Error('schedule time is invalid');
  const text = value.trim();
  const match = text.match(ABSOLUTE_TIME);
  if (!match) throw new Error('schedule time is invalid');
  const nextAt = Date.parse(text);
  if (!Number.isFinite(nextAt)) throw new Error('schedule time is invalid');
  const expected = [match[1], match[2], match[3], match[4], match[5], match[6] ?? '00'].map(Number);
  const shifted = match[7] === 'Z' ? nextAt : nextAt + offsetMs(match[7]);
  const date = new Date(shifted);
  const actual = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
  if (expected.some((part, index) => part !== actual[index])) throw new Error('schedule time is invalid');
  return { at: text, nextAt };
}

function offsetMs(offset) {
  const sign = offset.startsWith('-') ? -1 : 1;
  const [hours, minutes] = offset.slice(1).split(':').map(Number);
  return sign * ((hours * 60) + minutes) * 60_000;
}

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
      if (job.status !== 'pending' || typeof job.nextAt !== 'number' || job.nextAt > now()) continue;
      const claimed = await sessions.claimJob(job.id);
      if (claimed) due.push(claimed);
    }
    for (const job of due) onDue(job);
    if (!started) return;
    const nextAt = sessions.listJobs().reduce((soonest, job) => {
      if (job.status !== 'pending' || typeof job.nextAt !== 'number' || job.nextAt <= now()) return soonest;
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
  function currentPending(job) {
    const current = sessions.getJob(job.id);
    if (!current || current.threadKey !== job.threadKey || current.nextAt !== job.nextAt || current.cron !== job.cron) {
      throw new Error('schedule job was not found');
    }
    if (current.status !== 'pending') throw new Error('schedule job is not pending');
    return current;
  }
  return {
    registerToken(token, context) {
      tokens.set(token, context);
    },
    revokeToken(token) {
      tokens.delete(token);
    },
    contextFor(token) {
      return contextFor(token);
    },

    async schedule({ token, at, prompt, cron }) {
      const context = contextFor(token);
      const text = typeof prompt === 'string' ? prompt.trim() : '';
      const hasAt = typeof at === 'string' && at.trim().length > 0;
      const hasCron = typeof cron === 'string' && cron.trim().length > 0;
      if (!text) throw new Error('schedule prompt is required');
      if (hasAt === hasCron) throw new Error('schedule one time or one cron');
      const jobId = randomUUID();
      const next = hasCron ? nextCronTime(cron, now()) : parseAbsoluteTime(at);
      await sessions.saveJob(jobId, {
        threadKey: context.threadKey,
        channel: context.channel,
        threadTs: context.threadTs ?? null,
        chatId: context.chatId,
        prompt: text,
        nextAt: next.nextAt,
        ...(hasCron ? { cron: next.cron } : {}),
        status: 'pending',
      });
      await arm();
      return hasCron
        ? { jobId, cron: next.cron, nextAt: next.nextAt }
        : { jobId, at: next.at, nextAt: next.nextAt };
    },
    async list(token) {
      const context = contextFor(token);
      return {
        jobs: sessions.listJobs()
          .filter((job) => job.threadKey === context.threadKey && (job.status === 'pending' || job.status === 'firing'))
          .map((job) => ({
            jobId: job.id,
            status: job.status,
            at: job.cron ? null : new Date(job.nextAt).toISOString(),
            cron: job.cron ?? null,
            nextAt: job.nextAt,
            prompt: job.prompt,
          })),
      };
    },
    async cancel({ token, jobId }) {
      const job = ownPending(token, jobId);
      await sessions.cancelJob(job.id);
      await arm();
      return { jobId: job.id, status: 'cancelled' };
    },
    async update({ token, jobId, at, prompt, cron }) {
      const job = ownPending(token, jobId);
      const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : job.prompt;
      const hasAt = typeof at === 'string' && at.trim().length > 0;
      const hasCron = typeof cron === 'string' && cron.trim().length > 0;
      if (hasAt && hasCron) throw new Error('schedule one time or one cron');
      if (!hasAt && !hasCron && text === job.prompt) throw new Error('schedule update needs a time or a prompt');
      if (hasCron) {
        const next = nextCronTime(cron, now());
        const current = currentPending(job);
        await sessions.saveJob(job.id, withoutId(current, {
          prompt: text,
          cron: next.cron,
          nextAt: next.nextAt,
          status: 'pending',
        }));
        await arm();
        return { jobId: job.id, cron: next.cron, nextAt: next.nextAt };
      }
      if (hasAt) {
        const next = parseAbsoluteTime(at);
        const current = currentPending(job);
        await sessions.saveJob(job.id, withoutId(current, { prompt: text, nextAt: next.nextAt, status: 'pending' }, ['cron']));
        await arm();
        return { jobId: job.id, at: next.at, nextAt: next.nextAt };
      }
      await sessions.saveJob(job.id, withoutId(job, { prompt: text }));
      return job.cron
        ? { jobId: job.id, cron: job.cron, nextAt: job.nextAt }
        : { jobId: job.id, at: new Date(job.nextAt).toISOString(), nextAt: job.nextAt };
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
      for (const job of jobs) await sessions.cancelJob(job.id);
      await arm();
      return jobs.length;
    },
    recover() {
      return sessions.listJobs().filter((job) => job.status === 'firing');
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

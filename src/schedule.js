import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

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
}) {
  const tokens = new Map();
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
  function withoutId(job, changes = {}) {
    const { id, ...stored } = { ...job, ...changes };
    return stored;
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
    async schedule({ token, when, prompt }) {
      const context = contextFor(token);
      const text = typeof prompt === 'string' ? prompt.trim() : '';
      const timespec = timespecFor(when);
      if (!text) throw new Error('schedule prompt is required');
      const jobId = randomUUID();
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
            atTime: times.get(job.atJobId) ?? null,
            prompt: job.prompt,
          })),
      };
    },
    async cancel({ token, jobId }) {
      const job = ownPending(token, jobId);
      await removeAtJob(job.atJobId);
      await sessions.cancelJob(job.id);
      return { jobId: job.id, status: 'cancelled' };
    },
    async update({ token, jobId, when, prompt }) {
      const job = ownPending(token, jobId);
      const text = typeof prompt === 'string' && prompt.trim() ? prompt.trim() : job.prompt;
      const changesTime = typeof when === 'string' && when.trim().length > 0;
      if (!changesTime && text === job.prompt) throw new Error('schedule update needs a time or a prompt');
      if (!changesTime) {
        await sessions.saveJob(job.id, withoutId(job, { prompt: text }));
        return { jobId: job.id, atTime: (await listAtTimes()).get(job.atJobId) ?? null };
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
        await sessions.saveJob(job.id, withoutId(current, { prompt: text, atJobId: atJob.id, status: 'pending' }));
      } catch (error) {
        await removeAtJob(atJob.id);
        throw error;
      }
      await removeAtJob(current.atJobId);
      return { jobId: job.id, atTime: atJob.time };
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
      return jobs.length;
    },
    async recover() {
      const queued = await listAtIds();
      const due = [];
      for (const job of sessions.listJobs()) {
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

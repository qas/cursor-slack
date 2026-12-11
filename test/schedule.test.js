import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createScheduler, listenForSchedule, nextCronTime } from '../src/schedule.js';
import { openSessions } from '../src/sessions.js';

async function tempSessions(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-slack-schedule-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = await openSessions(path.join(directory, 'state.json'));
  return { directory, sessions };
}

test('schedules stay on the thread that requested them', async (t) => {
  const { sessions } = await tempSessions(t);
  const submitted = [];
  const removed = [];
  const scheduler = createScheduler({
    sessions,
    scheduleCli: '/bot/schedule-cli.js',
    socketPath: '/tmp/wake.sock',
    submitAtJob: async ({ timespec, command }) => {
      submitted.push({ timespec, command });
      return { id: String(submitted.length), time: 'Thu Dec 10 12:00:00 2026' };
    },
    removeAtJob: async (id) => { removed.push(id); },
    listAtIds: async () => new Set(['2']),
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1.1', chatId: 'chat-a' });
  scheduler.registerToken('token-b', { threadKey: 'thread-b', channel: 'C2', threadTs: '2.2', chatId: 'chat-b' });
  await scheduler.schedule({ token: 'token-a', when: 'now + 1 hour', prompt: 'check A' });
  await scheduler.schedule({ token: 'token-b', when: 'tomorrow 9am', prompt: 'check B' });
  assert.equal(await scheduler.cancelThread('thread-a'), 1);
  const jobs = sessions.listJobs();
  assert.equal(jobs.find((job) => job.threadKey === 'thread-a').status, 'cancelled');
  assert.equal(jobs.find((job) => job.threadKey === 'thread-b').status, 'pending');
  assert.deepEqual(removed, ['1']);
  assert.deepEqual(submitted[0].timespec, ['now', '+', '1', 'hour']);
  assert.match(submitted[0].command, /^'[^']+' '[^']+' --wake '[^']+' --socket '\/tmp\/wake\.sock'$/);
  assert.equal(submitted[0].command.startsWith('node '), false);
  assert.deepEqual(await scheduler.recover(), []);
});

test('a thread can list, update, and cancel only its own follow-ups', async (t) => {
  const { sessions } = await tempSessions(t);
  let nextId = 0;
  const removed = [];
  const scheduler = createScheduler({
    sessions,
    scheduleCli: '/bot/schedule-cli.js',
    socketPath: '/tmp/wake.sock',
    execPath: '/usr/bin/node',
    submitAtJob: async () => {
      nextId += 1;
      return { id: String(nextId), time: `time-${nextId}` };
    },
    removeAtJob: async (id) => { removed.push(id); },
    listAtTimes: async () => new Map([['1', 'time-1'], ['3', 'time-3']]),
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1', chatId: 'chat-a' });
  scheduler.registerToken('token-b', { threadKey: 'thread-b', channel: 'C2', threadTs: '2', chatId: 'chat-b' });
  const created = await scheduler.schedule({ token: 'token-a', when: 'now + 1 hour', prompt: 'check A' });
  await scheduler.schedule({ token: 'token-b', when: 'tomorrow 9am', prompt: 'check B' });
  const listed = await scheduler.list('token-a');
  assert.deepEqual(listed.jobs, [{ jobId: created.jobId, status: 'pending', atTime: 'time-1', cron: null, nextAt: null, prompt: 'check A' }]);
  await assert.rejects(() => scheduler.cancel({ token: 'token-a', jobId: sessions.listJobs().find((job) => job.threadKey === 'thread-b').id }), /schedule job was not found/);
  const updated = await scheduler.update({ token: 'token-a', jobId: created.jobId, prompt: 'check A later' });
  assert.equal(updated.jobId, created.jobId);
  assert.equal(sessions.getJob(created.jobId).prompt, 'check A later');
  assert.equal(sessions.getJob(created.jobId).atJobId, '1');
  const moved = await scheduler.update({ token: 'token-a', jobId: created.jobId, when: 'now + 2 hours' });
  assert.equal(moved.atTime, 'time-3');
  assert.equal(sessions.getJob(created.jobId).atJobId, '3');
  assert.deepEqual(removed, ['1']);
  await scheduler.cancel({ token: 'token-a', jobId: created.jobId });
  assert.equal(sessions.getJob(created.jobId).status, 'cancelled');
  assert.deepEqual((await scheduler.list('token-a')).jobs, []);
  assert.equal(sessions.listJobs().find((job) => job.threadKey === 'thread-b').status, 'pending');
  await assert.rejects(() => scheduler.update({ token: 'token-a', jobId: created.jobId, prompt: 'again' }), /schedule job is not pending/);
});

test('next cron time is the following occurrence', () => {
  const from = Date.parse('2026-12-10T15:00:00Z');
  assert.deepEqual(nextCronTime('0  9 * * 1', from, 'UTC'), {
    cron: '0 9 * * 1',
    nextAt: Date.parse('2026-12-14T09:00:00Z'),
  });
  assert.equal(nextCronTime('@daily', from, 'UTC').nextAt, Date.parse('2026-12-11T00:00:00Z'));
  assert.equal(nextCronTime('0 9 * * THU', from, 'UTC').nextAt, Date.parse('2026-12-17T09:00:00Z'));
  assert.throws(() => nextCronTime('not a cron', from, 'UTC'), /cron schedule is invalid/);
  assert.throws(() => nextCronTime('H * * * *', from, 'UTC'), /cron schedule is invalid/);
});

test('a repeating follow-up stays on its thread and runs a missed tick once', async (t) => {
  const { directory, sessions } = await tempSessions(t);
  let clock = Date.parse('2026-12-10T15:00:00Z');
  let timerId = 0;
  const timers = [];
  const delivered = [];
  const scheduler = createScheduler({
    sessions,
    scheduleCli: '/bot/schedule-cli.js',
    socketPath: '/tmp/wake.sock',
    now: () => clock,
    scheduleTimer: (fn, ms) => {
      timerId += 1;
      timers.push({ id: timerId, fn, ms });
      return timerId;
    },
    clearTimer: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
    submitAtJob: async () => ({ id: '8', time: 'noon' }),
    removeAtJob: async () => {},
    listAtTimes: async () => new Map(),
    listAtIds: async () => new Set(),
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1', chatId: 'chat-a' });
  scheduler.registerToken('token-b', { threadKey: 'thread-b', channel: 'C2', threadTs: '2', chatId: 'chat-b' });
  const created = await scheduler.schedule({ token: 'token-a', cron: '0 9 * * 1', prompt: 'weekly A' });
  assert.equal(created.nextAt, nextCronTime('0 9 * * 1', Date.parse('2026-12-10T15:00:00Z')).nextAt);
  assert.equal(sessions.getJob(created.jobId).atJobId, '');
  await assert.rejects(() => scheduler.schedule({ token: 'token-a', cron: 'nope', prompt: 'no' }), /cron schedule is invalid/);
  await assert.rejects(() => scheduler.schedule({ token: 'token-a', when: 'tomorrow', cron: '@daily', prompt: 'both' }), /schedule one time or one cron/);
  const other = await scheduler.schedule({ token: 'token-b', cron: '0 0 1 1 *', prompt: 'yearly B' });
  assert.deepEqual((await scheduler.list('token-a')).jobs, [{
    jobId: created.jobId,
    status: 'pending',
    atTime: null,
    cron: '0 9 * * 1',
    nextAt: created.nextAt,
    prompt: 'weekly A',
  }]);
  assert.deepEqual(await scheduler.recover(), []);
  clock = created.nextAt + 60_000;
  await scheduler.start((job) => { delivered.push(job.id); });
  assert.deepEqual(delivered, [created.jobId]);
  assert.equal(sessions.getJob(other.jobId).status, 'pending');
  assert.equal(await scheduler.claim(created.jobId), undefined);
  await scheduler.finish(created.jobId);
  assert.equal(sessions.getJob(created.jobId).status, 'pending');
  assert.equal(sessions.getJob(created.jobId).prompt, 'weekly A');
  assert.equal(sessions.getJob(created.jobId).nextAt, nextCronTime('0 9 * * 1', clock).nextAt);
  const reloaded = await openSessions(path.join(directory, 'state.json'));
  assert.equal(reloaded.getJob(created.jobId).cron, '0 9 * * 1');
  assert.equal(reloaded.getJob(created.jobId).status, 'pending');
  await assert.rejects(() => scheduler.cancel({ token: 'token-b', jobId: created.jobId }), /schedule job was not found/);
  const moved = await scheduler.update({ token: 'token-a', jobId: created.jobId, when: 'now + 1 hour' });
  assert.equal(moved.atTime, 'noon');
  assert.equal(sessions.getJob(created.jobId).cron, undefined);
  scheduler.stop();
});

test('a repeating timer waits for the next occurrence and caps the delay', async (t) => {
  const { sessions } = await tempSessions(t);
  let clock = Date.parse('2026-01-02T00:00:00Z');
  const timers = [];
  const scheduler = createScheduler({
    sessions,
    scheduleCli: '/bot/schedule-cli.js',
    socketPath: '/tmp/wake.sock',
    now: () => clock,
    scheduleTimer: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, ms });
      return id;
    },
    clearTimer: () => {},
    listAtTimes: async () => new Map(),
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: null, chatId: 'chat-a' });
  const yearly = await scheduler.schedule({ token: 'token-a', cron: '0 0 1 1 *', prompt: 'new year' });
  const delivered = [];
  await scheduler.start((job) => { delivered.push(job.id); });
  assert.deepEqual(delivered, []);
  assert.equal(timers[0].ms, 2_147_483_647);
  clock = yearly.nextAt;
  await timers[0].fn();
  assert.deepEqual(delivered, [yearly.jobId]);
  scheduler.stop();
});

test('a failed save removes the at job', async () => {
  const removed = [];
  const scheduler = createScheduler({
    sessions: { async saveJob() { throw new Error('disk full'); } },
    scheduleCli: '/bot/schedule-cli.js',
    socketPath: '/tmp/wake.sock',
    execPath: '/usr/bin/node',
    submitAtJob: async () => ({ id: '3', time: 'noon' }),
    removeAtJob: async (id) => { removed.push(id); },
  });
  scheduler.registerToken('token', { threadKey: 'thread-a', channel: 'C1', threadTs: null, chatId: 'chat-a' });
  await assert.rejects(
    () => scheduler.schedule({ token: 'token', when: 'now + 1 minute', prompt: 'wake up' }),
    /disk full/,
  );
  assert.deepEqual(removed, ['3']);
});

test('a pending job whose at job is gone is claimed once', async (t) => {
  const { sessions } = await tempSessions(t);
  const scheduler = createScheduler({
    sessions,
    scheduleCli: '/bot/schedule-cli.js',
    socketPath: '/tmp/wake.sock',
    submitAtJob: async () => ({ id: '9', time: 'noon' }),
    listAtIds: async () => new Set(),
  });
  scheduler.registerToken('token', { threadKey: 'thread-a', channel: 'C1', threadTs: null, chatId: 'chat-a' });
  const scheduled = await scheduler.schedule({ token: 'token', when: 'now + 5 minutes', prompt: 'wake up' });
  const due = await scheduler.recover();
  assert.equal(due.length, 1);
  assert.equal(due[0].id, scheduled.jobId);
  assert.equal(due[0].prompt, 'wake up');
  assert.equal(await scheduler.claim(scheduled.jobId), undefined);
  await sessions.finishJob(scheduled.jobId);
  assert.equal(sessions.getJob(scheduled.jobId).status, 'done');
  assert.equal(sessions.getJob(scheduled.jobId).prompt, '');
});

test('the schedule command reaches the bot for the active token only', async (t) => {
  const { directory, sessions } = await tempSessions(t);
  const socketPath = path.join(directory, 'wake.sock');
  const scheduler = createScheduler({
    sessions,
    scheduleCli: '/bot/schedule-cli.js',
    socketPath,
    submitAtJob: async () => ({ id: '4', time: 'noon' }),
    listAtIds: async () => new Set(['4']),
    listAtTimes: async () => new Map([['4', 'noon']]),
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1', chatId: 'chat-a' });
  const server = await listenForSchedule(socketPath, async (message) => {
    if (message?.type === 'schedule') return scheduler.schedule(message);
    if (message?.type === 'list') return scheduler.list(message.token);
    if (message?.type === 'cancel') return scheduler.cancel(message);
    if (message?.type === 'update') return scheduler.update(message);
    if (message?.type === 'wake') {
      const job = await scheduler.claim(message.jobId);
      return job ? { accepted: true } : { skipped: true };
    }
    throw new Error('schedule request is invalid');
  });
  t.after(() => server.close());
  const cli = fileURLToPath(new URL('../src/schedule-cli.js', import.meta.url));
  const runCli = (args, env) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
  const scheduled = await runCli(['--when', 'now + 1 minute', '--prompt', 'ping A'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(scheduled.code, 0);
  assert.match(scheduled.stdout, /^Scheduled .+ at noon\n$/);
  assert.equal(sessions.listJobs()[0].threadKey, 'thread-a');
  const listed = await runCli(['--list'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /pending at noon\nping A\n$/);
  const cancelled = await runCli(['--cancel', sessions.listJobs()[0].id], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(cancelled.code, 0);
  assert.match(cancelled.stdout, /^Cancelled /);
  const repeated = await runCli(['--cron', '@daily', '--prompt', 'every day'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(repeated.code, 0);
  assert.match(repeated.stdout, /^Scheduled .+ cron @daily\n/);
  const rejected = await runCli(['--when', 'now + 1 minute', '--prompt', 'ping B'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'expired',
  });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /schedule token is not active/);
  const skipped = await runCli(['--wake', 'missing', '--socket', socketPath], {});
  assert.equal(skipped.code, 0);
});

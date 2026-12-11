import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createScheduler, listenForSchedule, nextCronTime, parseAbsoluteTime } from '../src/schedule.js';
import { openSessions } from '../src/sessions.js';
import { shareFileToSlack } from '../src/slack-files.js';

async function tempSessions(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cursor-slack-schedule-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessions = await openSessions(path.join(directory, 'state.json'));
  return { directory, sessions };
}

function fakeClock(start) {
  let clock = start;
  let timerId = 0;
  const timers = [];
  return {
    now: () => clock,
    set(value) { clock = value; },
    timers,
    scheduleTimer: (fn, ms) => {
      timerId += 1;
      timers.push({ id: timerId, fn, ms });
      return timerId;
    },
    clearTimer: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  };
}

test('an absolute time requires a real calendar time and a zone', () => {
  assert.equal(parseAbsoluteTime('2026-12-11T09:00:00-05:00').nextAt, Date.parse('2026-12-11T14:00:00Z'));
  assert.equal(parseAbsoluteTime('2026-12-11T14:00:00Z').nextAt, Date.parse('2026-12-11T14:00:00Z'));
  assert.throws(() => parseAbsoluteTime('now + 2 hours'), /schedule time is invalid/);
  assert.throws(() => parseAbsoluteTime('2026-12-11T09:00:00'), /schedule time is invalid/);
  assert.throws(() => parseAbsoluteTime('2026-02-31T09:00:00Z'), /schedule time is invalid/);
});

test('next cron time is the following occurrence', () => {
  const from = Date.parse('2026-12-10T15:00:00Z');
  assert.deepEqual(nextCronTime('0  9 * * 1', from, 'UTC'), {
    cron: '0 9 * * 1',
    nextAt: Date.parse('2026-12-14T09:00:00Z'),
  });
  assert.equal(nextCronTime('0 9 * * THU', from, 'UTC').nextAt, Date.parse('2026-12-17T09:00:00Z'));
  assert.throws(() => nextCronTime('H * * * *', from, 'UTC'), /cron schedule is invalid/);
});

test('a thread keeps many one-shots and repeats, and only its own', async (t) => {
  const { directory, sessions } = await tempSessions(t);
  const clock = fakeClock(Date.parse('2026-12-10T15:00:00Z'));
  const delivered = [];
  const scheduler = createScheduler({
    sessions,
    now: clock.now,
    scheduleTimer: clock.scheduleTimer,
    clearTimer: clock.clearTimer,
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1', chatId: 'chat-a' });
  scheduler.registerToken('token-b', { threadKey: 'thread-b', channel: 'C2', threadTs: '2', chatId: 'chat-b' });
  const once = await scheduler.schedule({ token: 'token-a', at: '2026-12-11T09:00:00-05:00', prompt: 'once A' });
  const again = await scheduler.schedule({ token: 'token-a', at: '2026-12-12T09:00:00Z', prompt: 'once A2' });
  const weekly = await scheduler.schedule({ token: 'token-a', cron: '0 9 * * 1', prompt: 'weekly A' });
  await scheduler.schedule({ token: 'token-b', cron: '@daily', prompt: 'daily B' });
  assert.equal(sessions.listJobs().filter((job) => job.threadKey === 'thread-a').length, 3);
  assert.deepEqual((await scheduler.list('token-a')).jobs.map((job) => job.jobId), [once.jobId, again.jobId, weekly.jobId]);
  await assert.rejects(() => scheduler.cancel({ token: 'token-b', jobId: once.jobId }), /schedule job was not found/);
  assert.equal(await scheduler.cancelThread('thread-a'), 3);
  assert.equal(sessions.listJobs().filter((job) => job.threadKey === 'thread-b' && job.status === 'pending').length, 1);
  assert.equal(sessions.getJob(once.jobId).status, 'cancelled');
  const reloaded = await openSessions(path.join(directory, 'state.json'));
  assert.equal(reloaded.getJob(weekly.jobId).cron, '0 9 * * 1');
  assert.equal(reloaded.getJob(weekly.jobId).atJobId, undefined);
  await scheduler.start((job) => { delivered.push(job.id); });
  assert.deepEqual(delivered, []);
  scheduler.stop();
});

test('a missed one-shot runs once and a missed repeat arms the next occurrence', async (t) => {
  const { sessions } = await tempSessions(t);
  const clock = fakeClock(Date.parse('2026-12-10T15:00:00Z'));
  const delivered = [];
  const scheduler = createScheduler({
    sessions,
    now: clock.now,
    scheduleTimer: clock.scheduleTimer,
    clearTimer: clock.clearTimer,
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: null, chatId: 'chat-a' });
  const once = await scheduler.schedule({ token: 'token-a', at: '2026-12-10T12:00:00Z', prompt: 'late' });
  const weekly = await scheduler.schedule({ token: 'token-a', cron: '0 9 * * 1', prompt: 'weekly' });
  assert.deepEqual(scheduler.recover(), []);
  clock.set(weekly.nextAt + 60_000);
  await scheduler.start((job) => { delivered.push(job.id); });
  assert.deepEqual(delivered, [once.jobId, weekly.jobId]);
  assert.equal(await scheduler.claim(once.jobId), undefined);
  await scheduler.finish(once.jobId);
  await scheduler.finish(weekly.jobId);
  assert.equal(sessions.getJob(once.jobId).status, 'done');
  assert.equal(sessions.getJob(once.jobId).prompt, '');
  assert.equal(sessions.getJob(weekly.jobId).status, 'pending');
  assert.equal(sessions.getJob(weekly.jobId).prompt, 'weekly');
  assert.equal(sessions.getJob(weekly.jobId).nextAt, nextCronTime('0 9 * * 1', clock.now()).nextAt);
  const moved = await scheduler.update({ token: 'token-a', jobId: weekly.jobId, at: '2026-12-20T15:00:00Z' });
  assert.equal(moved.at, '2026-12-20T15:00:00Z');
  assert.equal(sessions.getJob(weekly.jobId).cron, undefined);
  scheduler.stop();
});

test('a future follow-up waits, and a long wait is capped', async (t) => {
  const { sessions } = await tempSessions(t);
  const clock = fakeClock(Date.parse('2026-01-02T00:00:00Z'));
  const scheduler = createScheduler({
    sessions,
    now: clock.now,
    scheduleTimer: clock.scheduleTimer,
    clearTimer: clock.clearTimer,
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: null, chatId: 'chat-a' });
  const yearly = await scheduler.schedule({ token: 'token-a', cron: '0 0 1 1 *', prompt: 'new year' });
  const delivered = [];
  await scheduler.start((job) => { delivered.push(job.id); });
  assert.deepEqual(delivered, []);
  assert.equal(clock.timers[0].ms, 2_147_483_647);
  clock.set(yearly.nextAt);
  await clock.timers[0].fn();
  assert.deepEqual(delivered, [yearly.jobId]);
  scheduler.stop();
});

test('the schedule command reaches the bot for the active token only', async (t) => {
  const { directory, sessions } = await tempSessions(t);
  const socketPath = path.join(directory, 'wake.sock');
  const scheduler = createScheduler({ sessions });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1', chatId: 'chat-a' });
  const server = await listenForSchedule(socketPath, async (message) => {
    if (message?.type === 'schedule') return scheduler.schedule(message);
    if (message?.type === 'list') return scheduler.list(message.token);
    if (message?.type === 'cancel') return scheduler.cancel(message);
    if (message?.type === 'update') return scheduler.update(message);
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
  const scheduled = await runCli(['--at', '2026-12-11T09:00:00-05:00', '--prompt', 'ping A'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(scheduled.code, 0);
  assert.match(scheduled.stdout, /^Scheduled .+ at 2026-12-11T09:00:00-05:00\n$/);
  const repeated = await runCli(['--cron', '@daily', '--prompt', 'every day'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(repeated.code, 0);
  assert.match(repeated.stdout, /^Scheduled .+ cron @daily\n/);
  const listed = await runCli(['--list'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(listed.code, 0);
  assert.match(listed.stdout, /pending at 2026-12-11T14:00:00.000Z\nping A\n/);
  assert.match(listed.stdout, /pending cron @daily next /);
  const rejected = await runCli(['--at', '2026-12-11T09:00:00Z', '--prompt', 'ping B'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'expired',
  });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /schedule token is not active/);
  const natural = await runCli(['--at', 'tomorrow 9am', '--prompt', 'no'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(natural.code, 1);
  assert.match(natural.stderr, /schedule time is invalid/);
});

test('share requests authorize only the active token for that thread', async (t) => {
  const { directory, sessions } = await tempSessions(t);
  const socketPath = path.join(directory, 'wake.sock');
  const filePath = path.join(directory, 'out.txt');
  await writeFile(filePath, 'shared-bytes');
  const uploads = [];
  const scheduler = createScheduler({ sessions });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1.1', chatId: 'chat-a' });
  const fakeClient = {
    files: {
      async uploadV2(args) {
        uploads.push(args);
        return { ok: true };
      },
    },
  };
  const server = await listenForSchedule(socketPath, async (message) => {
    if (message?.type === 'share') {
      const context = scheduler.contextFor(message.token);
      return shareFileToSlack({
        client: fakeClient,
        channel: context.channel,
        threadTs: context.threadTs,
        filePath: message.file,
        comment: message.comment,
      });
    }
    throw new Error('schedule request is invalid');
  });
  t.after(() => server.close());
  const cli = fileURLToPath(new URL('../src/share-cli.js', import.meta.url));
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
  const shared = await runCli(['--file', filePath, '--comment', 'here'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(shared.code, 0);
  assert.match(shared.stdout, /^Shared /);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].channel_id, 'C1');
  assert.equal(uploads[0].thread_ts, '1.1');
  assert.equal(uploads[0].file, path.resolve(filePath));
  assert.equal(uploads[0].initial_comment, 'here');
  const rejected = await runCli(['--file', filePath], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'expired',
  });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /schedule token is not active/);
  assert.equal(uploads.length, 1);
  scheduler.revokeToken('token-a');
  const revoked = await runCli(['--file', filePath], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'token-a',
  });
  assert.equal(revoked.code, 1);
  assert.match(revoked.stderr, /schedule token is not active/);
});

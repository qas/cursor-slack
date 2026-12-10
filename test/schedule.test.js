import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createScheduler, listenForSchedule } from '../src/schedule.js';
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
  });
  scheduler.registerToken('token-a', { threadKey: 'thread-a', channel: 'C1', threadTs: '1', chatId: 'chat-a' });
  const server = await listenForSchedule(socketPath, async (message) => {
    if (message?.type === 'schedule') return scheduler.schedule(message);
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
  const rejected = await runCli(['--when', 'now + 1 minute', '--prompt', 'ping B'], {
    CURSOR_SCHEDULE_SOCKET: socketPath,
    CURSOR_SCHEDULE_TOKEN: 'expired',
  });
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /schedule token is not active/);
  const skipped = await runCli(['--wake', 'missing', '--socket', socketPath], {});
  assert.equal(skipped.code, 0);
});

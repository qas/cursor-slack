import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_RECENT_MESSAGES = 1_000;
const JOB_STATUSES = new Set(['pending', 'firing', 'done', 'cancelled']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validJob(job) {
  return isRecord(job)
    && typeof job.threadKey === 'string'
    && job.threadKey.length > 0
    && typeof job.channel === 'string'
    && (job.threadTs === null || typeof job.threadTs === 'string')
    && typeof job.chatId === 'string'
    && typeof job.prompt === 'string'
    && typeof job.atJobId === 'string'
    && JOB_STATUSES.has(job.status)
    && (job.cron === undefined || (typeof job.cron === 'string' && job.cron.length > 0 && Number.isFinite(job.nextAt)))
    && (job.nextAt === undefined || Number.isFinite(job.nextAt));
}

function validState(value) {
  return isRecord(value)
    && value.version === 3
    && isRecord(value.chats)
    && Object.values(value.chats).every((chatId) => typeof chatId === 'string')
    && Array.isArray(value.messages)
    && value.messages.every((identity) => typeof identity === 'string')
    && isRecord(value.jobs)
    && Object.values(value.jobs).every(validJob);
}

function loadState(value) {
  if (!validState(value)) throw new Error('Slack agent session state is invalid');
  return {
    version: 3,
    chats: value.chats,
    messages: [...new Set(value.messages)].slice(-MAX_RECENT_MESSAGES),
    jobs: value.jobs,
  };
}

export async function openSessions(filePath) {
  let state = { version: 3, chats: {}, messages: [], jobs: {} };
  let compactLoadedMessages = false;
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    state = loadState(parsed);
    compactLoadedMessages = parsed.messages.length !== state.messages.length;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const messages = new Set(state.messages);
  let writeTail = Promise.resolve();
  async function persist() {
    const snapshot = JSON.stringify(state);
    const write = async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const temporaryPath = `${filePath}.${process.pid}.tmp`;
      await fs.writeFile(temporaryPath, snapshot, { mode: 0o600 });
      await fs.rename(temporaryPath, filePath);
    };
    const pending = writeTail.then(write);
    writeTail = pending.catch(() => {});
    await pending;
  }
  if (compactLoadedMessages) await persist();
  return {
    getChat(key) {
      return state.chats[key];
    },
    async setChat(key, chatId) {
      state.chats[key] = chatId;
      await persist();
    },
    hasMessage(messageIdentity) {
      return messages.has(messageIdentity);
    },
    async recordMessage(messageIdentity) {
      if (messages.has(messageIdentity)) return;
      messages.add(messageIdentity);
      if (messages.size > MAX_RECENT_MESSAGES) messages.delete(messages.values().next().value);
      state.messages = [...messages];
      await persist();
    },
    getJob(jobId) {
      const job = state.jobs[jobId];
      return job ? { id: jobId, ...job } : undefined;
    },
    listJobs() {
      return Object.entries(state.jobs).map(([id, job]) => ({ id, ...job }));
    },
    async saveJob(jobId, job) {
      state.jobs[jobId] = job;
      await persist();
    },
    async claimJob(jobId) {
      const job = state.jobs[jobId];
      if (!job || job.status !== 'pending') return undefined;
      job.status = 'firing';
      const claimed = { id: jobId, ...job };
      await persist();
      return claimed;
    },
    async finishJob(jobId) {
      const job = state.jobs[jobId];
      if (!job || job.status !== 'firing') return;
      job.status = 'done';
      job.prompt = '';
      await persist();
    },
    async rearmJob(jobId, nextAt) {
      const job = state.jobs[jobId];
      if (!job || job.status !== 'firing' || typeof job.cron !== 'string' || !Number.isFinite(nextAt)) return false;
      job.status = 'pending';
      job.nextAt = nextAt;
      await persist();
      return true;
    },
    async cancelJob(jobId) {
      const job = state.jobs[jobId];
      if (!job || job.status === 'done' || job.status === 'cancelled') return;
      job.status = 'cancelled';
      job.prompt = '';
      await persist();
    },
  };
}

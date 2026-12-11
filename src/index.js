import { App } from '@slack/bolt';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { askAgent, createChat, CursorRunInterrupted, initializeChat, interruptRun, stopCursorProcesses } from './cursor-agent.js';
import { createScheduler, listenForSchedule, scheduleCommand } from './schedule.js';
import { openSessions } from './sessions.js';
import {
  formatInboundFilesPrompt,
  isSelfSlackMessage,
  messageHasFiles,
  saveInboundFiles,
  shareCommand,
  shareFileToSlack,
  shouldAcceptInboundEvent,
} from './slack-files.js';
import { toSlackMrkdwn } from './slack-markdown.js';
import { shouldProcessMessage, shouldStartChat, slackMessageIdentity } from './slack-message-policy.js';
import { formatScheduledPrompt, formatSlackPrompt } from './slack-prompt.js';
import { isStopMessage } from './stop-message.js';
import { createTurns } from './turns.js';

const config = loadConfig();
const sessions = await openSessions(config.statePath);
const botDir = path.dirname(fileURLToPath(import.meta.url));
const scheduleCli = path.join(botDir, 'schedule-cli.js');
const shareCli = path.join(botDir, 'share-cli.js');
const scheduleInvocation = scheduleCommand(process.execPath, scheduleCli);
const shareInvocation = shareCommand(process.execPath, shareCli);
const socketPath = path.join(path.dirname(config.statePath), 'wake.sock');
const scheduler = createScheduler({ sessions });
const turns = createTurns();
const app = new App({
  token: config.botToken,
  appToken: config.appToken,
  socketMode: true,
});
const threadQueues = new Map();
let botIdentity = null;

function threadKey(teamId, channelId, threadTs) {
  return `${teamId}:${channelId}:${threadTs}`;
}

function enqueue(key, operation) {
  const previous = threadQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  threadQueues.set(key, current);
  current.finally(() => {
    if (threadQueues.get(key) === current) threadQueues.delete(key);
  }).catch(() => {});
  return current;
}

function messageText(text) {
  return (text ?? '').trim();
}

function log(operation, fields = {}) {
  process.stdout.write(`${JSON.stringify({ operation, ...fields })}\n`);
}

async function react(client, channel, timestamp, name, method) {
  try {
    await client.reactions[method]({ channel, timestamp, name });
  } catch {
    log('slack_reaction_failed', { method, name });
  }
}

async function postThread(client, channel, threadTs, text) {
  const reply = { channel, text: toSlackMrkdwn(text).slice(0, 39_000) };
  if (threadTs) reply.thread_ts = threadTs;
  await client.chat.postMessage(reply);
}

function openSchedule(context) {
  const token = randomUUID();
  scheduler.registerToken(token, context);
  return {
    env: {
      CURSOR_SCHEDULE_SOCKET: socketPath,
      CURSOR_SCHEDULE_TOKEN: token,
    },
    close() {
      scheduler.revokeToken(token);
    },
  };
}

async function deliverScheduledJob(job) {
  await enqueue(job.threadKey, async () => {
    const current = sessions.getJob(job.id);
    if (!current || current.status !== 'firing') return;
    const generation = turns.current(job.threadKey);
    const schedule = openSchedule({
      threadKey: job.threadKey,
      channel: job.channel,
      threadTs: job.threadTs,
      chatId: job.chatId,
    });
    try {
      const responses = await askAgent({
        chatId: job.chatId,
        prompt: formatScheduledPrompt({
          prompt: job.prompt,
          scheduleCommand: scheduleInvocation,
          shareCommand: shareInvocation,
        }),
        workspace: config.workspace,
        model: config.model,
        runKey: job.threadKey,
        env: schedule.env,
        isCurrent: () => turns.isCurrent(job.threadKey, generation),
      });
      if (!turns.isCurrent(job.threadKey, generation)) return;
      for (const response of responses) await postThread(app.client, job.channel, job.threadTs, response);
    } catch (error) {
      if (error instanceof CursorRunInterrupted || !turns.isCurrent(job.threadKey, generation)) return;
      log('scheduled_follow_up_failed', { error: error instanceof Error ? error.message : 'unknown error' });
      await postThread(app.client, job.channel, job.threadTs, 'I hit an error while handling that scheduled follow-up. Check the bot log for details.');
    } finally {
      schedule.close();
      await scheduler.finish(job.id);
    }
  });
}

async function handleMessage({ event, body, client, isMention }) {
  if (isSelfSlackMessage(event, botIdentity)) return;
  if (!shouldProcessMessage({ channelType: event.channel_type, isMention, text: event.text })) return;
  const isDm = event.channel_type === 'im';
  const isBot = typeof event.bot_id === 'string' && event.bot_id.length > 0;
  const isAllowedBot = isBot && (config.allowedBotIds.has(event.bot_id) || config.allowedBotIds.has(event.bot_profile?.app_id));
  if (isBot ? !isAllowedBot : !config.allowedUserIds.has(event.user)) return;
  if (!isDm && !config.allowedChannelIds.has(event.channel)) return;
  if (!shouldAcceptInboundEvent({ subtype: event.subtype, isBot })) return;
  const hasFiles = messageHasFiles(event);
  const replyThreadTs = isDm ? event.thread_ts : (event.thread_ts ?? event.ts);
  const conversationTs = isDm ? 'direct' : (event.thread_ts ?? event.ts);
  const text = messageText(event.text);
  if (!text && !hasFiles) return;
  const teamId = body.team_id;
  if (!teamId || !event.channel || !event.ts) return;
  const key = threadKey(teamId, event.channel, conversationTs);
  const messageIdentity = slackMessageIdentity({ teamId, channelId: event.channel, timestamp: event.ts });
  if (sessions.hasMessage(messageIdentity)) return;
  await sessions.recordMessage(messageIdentity);
  if (text && isStopMessage(text)) {
    turns.bump(key);
    interruptRun(key);
    await scheduler.cancelThread(key);
    await postThread(client, event.channel, replyThreadTs, 'Stopped.');
    await enqueue(key, async () => {
      await scheduler.cancelThread(key);
    });
    return;
  }
  const generation = turns.bump(key);
  interruptRun(key);
  await enqueue(key, async () => {
    if (!sessions.getChat(key) && !shouldStartChat({ channelType: event.channel_type, isMention, text: event.text })) return;
    await react(client, event.channel, event.ts, 'hourglass_flowing_sand', 'add');
    try {
      if (!turns.isCurrent(key, generation)) return;
      let chatId = sessions.getChat(key);
      let newSession = false;
      if (!chatId) {
        chatId = createChat();
        await sessions.setChat(key, chatId);
        newSession = true;
        if (config.systemPrompt) {
          const schedule = openSchedule({ threadKey: key, channel: event.channel, threadTs: replyThreadTs ?? null, chatId });
          try {
            await initializeChat({
              chatId,
              prompt: config.systemPrompt,
              workspace: config.workspace,
              model: config.model,
              newSession,
              runKey: key,
              env: schedule.env,
              isCurrent: () => turns.isCurrent(key, generation),
            });
          } finally {
            schedule.close();
          }
          newSession = false;
        }
      }
      if (!turns.isCurrent(key, generation)) return;
      let filesPrompt;
      if (hasFiles) {
        const inbound = await saveInboundFiles({
          token: config.botToken,
          files: event.files,
          threadKey: key,
        });
        filesPrompt = formatInboundFilesPrompt(inbound) || undefined;
      }
      const schedule = openSchedule({ threadKey: key, channel: event.channel, threadTs: replyThreadTs ?? null, chatId });
      let responses;
      try {
        responses = await askAgent({
          chatId,
          prompt: formatSlackPrompt({
            text,
            userId: event.user,
            botId: isBot ? event.bot_id : undefined,
            botAppId: isBot ? event.bot_profile?.app_id : undefined,
            botName: isBot ? event.bot_profile?.name : undefined,
            scheduleCommand: scheduleInvocation,
            shareCommand: shareInvocation,
            filesPrompt,
          }),
          workspace: config.workspace,
          model: config.model,
          newSession,
          runKey: key,
          env: schedule.env,
          isCurrent: () => turns.isCurrent(key, generation),
        });
      } finally {
        schedule.close();
      }
      if (!turns.isCurrent(key, generation)) return;
      for (const response of responses) await postThread(client, event.channel, replyThreadTs, response);
      await react(client, event.channel, event.ts, 'white_check_mark', 'add');
    } catch (error) {
      if (error instanceof CursorRunInterrupted || !turns.isCurrent(key, generation)) return;
      log('agent_message_failed', { error: error instanceof Error ? error.message : 'unknown error' });
      await postThread(client, event.channel, replyThreadTs, 'I hit an error while handling that message. Check the bot log for details.');
      await react(client, event.channel, event.ts, 'x', 'add');
    } finally {
      await react(client, event.channel, event.ts, 'hourglass_flowing_sand', 'remove');
    }
  });
}

app.event('app_mention', async ({ event, body, client }) => {
  await handleMessage({ event, body, client, isMention: true });
});

app.message(async ({ message, body, client }) => {
  if ((!('user' in message) && !('bot_id' in message)) || !('channel' in message) || !('ts' in message)) return;
  await handleMessage({ event: message, body, client, isMention: false });
});

function handoff(job) {
  deliverScheduledJob(job).catch((error) => {
    log('scheduled_follow_up_failed', { error: error instanceof Error ? error.message : 'unknown error' });
  });
}

const scheduleServer = await listenForSchedule(socketPath, async (message) => {
  if (message?.type === 'schedule') return scheduler.schedule(message);
  if (message?.type === 'list') return scheduler.list(message.token);
  if (message?.type === 'cancel') return scheduler.cancel(message);
  if (message?.type === 'update') return scheduler.update(message);
  if (message?.type === 'share') {
    const context = scheduler.contextFor(message.token);
    return shareFileToSlack({
      client: app.client,
      channel: context.channel,
      threadTs: context.threadTs,
      filePath: message.file,
      comment: message.comment,
    });
  }
  throw new Error('schedule request is invalid');
});
try {
  const auth = await app.client.auth.test();
  botIdentity = {
    userId: typeof auth.user_id === 'string' ? auth.user_id : undefined,
    botId: typeof auth.bot_id === 'string' ? auth.bot_id : undefined,
  };
  await app.start();
} catch (error) {
  await scheduleServer.close();
  throw error;
}
for (const job of await scheduler.recover()) handoff(job);
await scheduler.start(handoff);
log('slack_agent_started', { channelIds: [...config.allowedChannelIds], workspace: config.workspace });

async function shutdown() {
  scheduler.stop();
  const stoppingCursorProcesses = stopCursorProcesses();
  try {
    await app.stop();
    await scheduleServer.close();
  } finally {
    await stoppingCursorProcesses;
    process.exit(0);
  }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

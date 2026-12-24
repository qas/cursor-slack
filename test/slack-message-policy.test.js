import assert from 'node:assert/strict';
import test from 'node:test';
import { isSelfSlackMessage, messageHasFiles, shouldAcceptInboundEvent } from '../src/slack-files.js';
import {
  conversationThreadRefs,
  shouldProcessMessage,
  shouldStartChat,
  slackMessageIdentity,
} from '../src/slack-message-policy.js';

test('channel messages without a mention or trigger phrase are ignored', () => {
  assert.equal(shouldProcessMessage({ channelType: 'channel', isMention: false }), false);
  assert.equal(shouldProcessMessage({ channelType: 'channel', isMention: true }), true);
});

test('channel messages containing Cursor Agent trigger case-insensitively', () => {
  assert.equal(shouldProcessMessage({ channelType: 'channel', text: 'Hey Cursor Agent, help with this.' }), true);
  assert.equal(shouldProcessMessage({ channelType: 'channel', text: 'Hey cursor agent, help with this.' }), true);
  assert.equal(shouldProcessMessage({ channelType: 'channel', text: 'Cursor agents are useful.' }), false);
});

test('mentions and the trigger phrase can both start new chats', () => {
  assert.equal(shouldStartChat({ channelType: 'channel', isMention: true }), true);
  assert.equal(shouldStartChat({ channelType: 'channel', isMention: false, text: 'Cursor Agent, help me.' }), true);
  assert.equal(shouldStartChat({ channelType: 'channel', isMention: false, text: 'Just chatting.' }), false);
});

test('a normal first direct message starts a chat without a mention', () => {
  assert.equal(shouldProcessMessage({ channelType: 'im', isMention: false }), true);
  assert.equal(shouldStartChat({ channelType: 'im', isMention: false, text: 'Hey, can you help?' }), true);
});

test('file_share and empty caption are accepted while unrelated subtypes stay dropped', () => {
  assert.equal(shouldAcceptInboundEvent({ subtype: undefined }), true);
  assert.equal(shouldAcceptInboundEvent({ subtype: 'file_share' }), true);
  assert.equal(shouldAcceptInboundEvent({ subtype: 'bot_message', isBot: true }), true);
  assert.equal(shouldAcceptInboundEvent({ subtype: 'bot_message', isBot: false }), false);
  assert.equal(shouldAcceptInboundEvent({ subtype: 'message_changed' }), false);
  assert.equal(shouldAcceptInboundEvent({ subtype: 'channel_join' }), false);
  assert.equal(messageHasFiles({ files: [{ id: 'F1', name: 'a.png' }] }), true);
  assert.equal(messageHasFiles({ files: [] }), false);
  assert.equal(messageHasFiles({}), false);
  assert.equal(shouldProcessMessage({ channelType: 'im', isMention: false, text: '' }), true);
  assert.equal(shouldStartChat({ channelType: 'im', isMention: false, text: '' }), true);
  assert.equal(shouldProcessMessage({ channelType: 'channel', isMention: false, text: '' }), false);
  assert.equal(shouldStartChat({ channelType: 'channel', isMention: false, text: '' }), false);
  assert.equal(shouldStartChat({ channelType: 'channel', isMention: false, text: 'Cursor Agent see this file' }), true);
  assert.equal(shouldStartChat({ channelType: 'channel', isMention: true, text: '' }), true);
});

test('the bot ignores its own user and bot identity', () => {
  const identity = { userId: 'Ubot', botId: 'Bbot' };
  assert.equal(isSelfSlackMessage({ user: 'Ubot', text: 'hi' }, identity), true);
  assert.equal(isSelfSlackMessage({ bot_id: 'Bbot', text: 'uploaded' }, identity), true);
  assert.equal(isSelfSlackMessage({ user: 'U123', text: 'hi' }, identity), false);
  assert.equal(isSelfSlackMessage({ user: 'Ubot' }, null), false);
});

test('conversation keys follow the thread root for channels and direct messages', () => {
  assert.deepEqual(
    conversationThreadRefs({ threadTs: undefined, messageTs: '100.0' }),
    { conversationTs: '100.0', replyThreadTs: '100.0' },
  );
  assert.deepEqual(
    conversationThreadRefs({ threadTs: '100.0', messageTs: '100.1' }),
    { conversationTs: '100.0', replyThreadTs: '100.0' },
  );
});

test('message identity is stable across Slack event types for the same message', () => {
  assert.equal(
    slackMessageIdentity({ teamId: 'T123', channelId: 'C123', timestamp: '123.456' }),
    'T123:C123:123.456',
  );
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { createChat, resetCursorAgentTestState } from '../src/cursor-agent.js';

test('createChat mints a session id', () => {
  resetCursorAgentTestState();
  assert.match(createChat(), /^[0-9a-f-]{36}$/i);
});
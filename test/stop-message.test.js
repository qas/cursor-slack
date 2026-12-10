import assert from 'node:assert/strict';
import test from 'node:test';
import { isStopMessage } from '../src/stop-message.js';

test('a halt on its own is a stop', () => {
  assert.equal(isStopMessage('<@UBOT> hey, no, stop'), true);
  assert.equal(isStopMessage('Cursor Agent, never mind'), true);
  assert.equal(isStopMessage('please cancel that'), true);
});

test('a halt that includes a new instruction is not a stop', () => {
  assert.equal(isStopMessage('<@UBOT> stop and do this instead'), false);
  assert.equal(isStopMessage('actually, change the approach'), false);
});

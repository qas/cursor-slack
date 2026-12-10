import assert from 'node:assert/strict';
import test from 'node:test';
import { createTurns } from '../src/turns.js';

test('a newer message supersedes only its own thread', () => {
  const turns = createTurns();
  const first = turns.bump('thread-a');
  const other = turns.bump('thread-b');
  const second = turns.bump('thread-a');
  assert.equal(turns.isCurrent('thread-a', first), false);
  assert.equal(turns.isCurrent('thread-a', second), true);
  assert.equal(turns.isCurrent('thread-b', other), true);
  assert.equal(turns.current('thread-b'), other);
});

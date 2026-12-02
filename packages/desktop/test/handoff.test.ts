import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeHandoff } from '@xsb/protocol';
import { ClaudeHandoff } from '../src/claude-handoff.mjs';

const request = { sessionId: 'session', prompt: [{type: 'text', text: 'question'}], _meta: { [NativeHandoff]: 'history' } };
const event = { session_id: 'session', prompt: 'question' };

for (const first of ['receipt', 'hook']) test(`Claude handoff waits for both delivery and insertion: ${first} first`, async () => {
  const state = new ClaudeHandoff();
  const receipts: unknown[] = [];
  const pending = { resolve: value => receipts.push(value), reject: assert.fail };
  state.arm(request, 'id', pending, false);
  assert.deepEqual(await state.hook({ ...event, agent_id: 'child' }), {});
  assert.deepEqual(await state.hook({ ...event, session_id: 'other' }), {});
  assert.deepEqual(await state.hook({ ...event, source: 'system' }), {});
  assert.deepEqual(await state.hook({ ...event, prompt: 'other' }), {});
  assert.throws(() => state.arm({ ...request, _meta: {} }, 'other', pending, false));
  if (first === 'receipt') pending.resolve('id');
  assert.deepEqual(receipts, []);
  assert.equal((await state.hook(event)).hookSpecificOutput.additionalContext, 'history');
  if (first === 'hook') pending.resolve('id');
  assert.deepEqual(receipts, ['id']);
  assert.deepEqual(await state.hook(event), {});
});

test('stopping after Claude inserted the message preserves its receipt and withdraws only the handoff', async () => {
  const state = new ClaudeHandoff();
  const receipt = Promise.withResolvers();
  const pending = { resolve: receipt.resolve, reject: receipt.reject };
  state.arm(request, 'id', pending, false);
  pending.resolve({ messageId: 'id' });
  state.clear(undefined, Object.assign(Error('cancelled'), { code: -32800 }));
  assert.deepEqual(await receipt.promise, { messageId: 'id' });
  assert.deepEqual(await state.hook(event), {});
});

test('a withdrawn Claude handoff never reaches a later identical question', async () => {
  const state = new ClaudeHandoff();
  let error;
  const pending = {resolve: assert.fail, reject: reason => { error = reason; }};
  assert.throws(() => state.arm(request, 'id', pending, true));
  state.arm(request, 'id', pending, false);
  const cancelled = Error('cancelled');
  state.clear('id', cancelled);
  assert.equal(error, cancelled);
  assert.deepEqual(await state.hook(event), {});
});

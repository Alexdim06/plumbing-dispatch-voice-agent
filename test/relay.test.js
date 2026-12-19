import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { config } from '../src/config.js';
import { bus } from '../src/events.js';
import { budgetSnapshot, _resetBudget } from '../src/budget.js';
import { handleRelay } from '../src/relay.js';

const fakeWs = () => Object.assign(new EventEmitter(), {
  readyState: 1, sent: [],
  send(s) { this.sent.push(JSON.parse(s)); },
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); },
});
const msg = (ws, m) => ws.emit('message', Buffer.from(typeof m === 'string' ? m : JSON.stringify(m)));
const tick = () => new Promise((r) => setTimeout(r, 10));

function stub() {
  const calls = { created: null, interrupts: [], closed: false };
  const createSession = (args) => {
    calls.created = args;
    return {
      greeting: 'hi',
      async onPrompt(text, send) { send({ type: 'text', token: `you said ${text}`, last: false }); send({ type: 'text', token: '', last: true }); },
      onInterrupt(u) { calls.interrupts.push(u); },
      close() { calls.closed = true; },
    };
  };
  return { calls, createSession };
}

test('setup → prompt streams tokens, interrupt reaches session, close counts seconds', async () => {
  _resetBudget();
  const events = []; const on = (e) => events.push(e); bus.on('event', on);
  const { calls, createSession } = stub();
  const ws = fakeWs();
  handleRelay(ws, { mode: 'tech', createSession });
  msg(ws, { type: 'setup', callSid: 'CA1', from: '+1555', customParameters: { jobId: 'J1' } });
  await tick();
  assert.deepEqual(calls.created, { callSid: 'CA1', from: '+1555', mode: 'tech', params: { jobId: 'J1' } });
  msg(ws, { type: 'prompt', voicePrompt: 'water everywhere', last: true });
  await tick();
  assert.deepEqual(ws.sent, [{ type: 'text', token: 'you said water everywhere', last: false }, { type: 'text', token: '', last: true }]);
  msg(ws, { type: 'interrupt', utteranceUntilInterrupt: 'you said' });
  await tick();
  assert.deepEqual(calls.interrupts, ['you said']);
  ws.close();
  bus.off('event', on);
  assert.equal(calls.closed, true);
  const types = events.map((e) => e.type);
  assert.ok(types.includes('call.start') && types.includes('call.end'));
  assert.equal(typeof budgetSnapshot().seconds, 'number');
});

test('maxCallSeconds sends end and closes', async () => {
  const saved = config.maxCallSeconds; config.maxCallSeconds = 0.02;
  const ws = fakeWs();
  handleRelay(ws, { createSession: stub().createSession });
  msg(ws, { type: 'setup', callSid: 'CA2', from: '+1' });
  await new Promise((r) => setTimeout(r, 60));
  config.maxCallSeconds = saved;
  assert.equal(ws.readyState, 3);
  assert.equal(ws.sent.at(-1).type, 'end');
  assert.equal(JSON.parse(ws.sent.at(-1).handoffData).reason, 'max-duration');
});

test('malformed JSON and session errors do not crash', async () => {
  const ws = fakeWs();
  handleRelay(ws, { createSession: () => ({ onPrompt: async () => { throw new Error('boom'); }, onInterrupt() {}, close() {} }) });
  msg(ws, '{not json');
  msg(ws, { type: 'prompt', voicePrompt: 'before setup' });
  msg(ws, { type: 'setup', callSid: 'CA3' });
  msg(ws, { type: 'prompt', voicePrompt: 'x', last: true });
  await tick();
  ws.close();
  assert.equal(ws.readyState, 3);
});

test('socket that never sends setup is closed', async () => {
  const ws = fakeWs();
  handleRelay(ws, { createSession: stub().createSession, setupTimeoutMs: 20 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ws.readyState, 3);
});

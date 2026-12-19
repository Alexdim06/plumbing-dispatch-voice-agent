import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bus } from '../src/events.js';
import { config } from '../src/config.js';
import { createSession, getGreeting, trimHistory, isClosing } from '../src/agent/index.js';
import { streamChat, parseSSE, readCompletion } from '../src/agent/llm.js';

const tools = ['check_service_area', 'get_price_estimate', 'create_job', 'dispatch_technician', 'send_sms', 'transfer_to_human', 'accept_job']
  .map((name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));
const results = {
  check_service_area: { in_area: true }, get_price_estimate: { visit_fee: 149, range_low: 400, range_high: 1400 },
  create_job: { job_id: 'J1' }, dispatch_technician: { status: 'calling', tech_name: 'Mike' }, send_sms: { sent: true },
  transfer_to_human: { handoff: true }, accept_job: { status: 'assigned' },
};
function stubTools() {
  const calls = [];
  return { calls, tools, runTool: async (name, input, ctx) => { calls.push({ name, input, ctx }); return results[name]; } };
}
function events() {
  const list = [];
  const on = (e) => list.push(e);
  bus.on('event', on);
  return { list, off: () => bus.off('event', on) };
}
async function say(s, text) {
  const out = [];
  await s.onPrompt(text, (m) => out.push(m));
  return { out, text: out.filter((m) => m.type === 'text').map((m) => m.token).join(''), end: out.find((m) => m.type === 'end') };
}
// Fake fetch Response streaming the given SSE lines in arbitrary byte splits.
const sse = (parts) => ({ ok: true, status: 200, body: parts.map((p) => new TextEncoder().encode(p)) });
const chunk = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

test('mock conversation: shutoff guidance → ZIP → price → create_job → dispatch → SMS', async () => {
  const t = stubTools();
  const s = createSession({ callSid: 'C1', from: '+15125550100', mode: 'customer' }, t);
  assert.match(s.greeting, /water leaking/);
  assert.match((await say(s, 'Water is spraying everywhere from a burst pipe!')).text, /shutoff valve/);
  assert.match((await say(s, 'Which valve?')).text, /main pipe/);
  assert.match((await say(s, 'wait')).text, /Take your time/);
  assert.match((await say(s, 'ok I turned it off')).text, /ZIP/);
  const r = await say(s, '78701');
  assert.match(r.text, /149 dollars/);
  assert.deepEqual(r.out.at(-1), { type: 'text', token: '', last: true });
  assert.match((await say(s, '123 Main Street')).text, /^One moment, booking that now\. You're all set/);
  const q = await say(s, 'thanks, how long until they get here?');
  assert.equal(q.end, undefined);
  assert.match(q.text, /arrival time/);
  assert.deepEqual(t.calls.map((c) => c.name),
    ['check_service_area', 'get_price_estimate', 'create_job', 'dispatch_technician', 'send_sms']);
  assert.deepEqual(t.calls[0].ctx, { callSid: 'C1', from: '+15125550100', mode: 'customer', jobId: undefined });
  assert.equal(t.calls[3].input.job_id, 'J1');
  assert.equal(t.calls[4].input.to, '+15125550100');
  const bye = await say(s, "thanks, that's all");
  assert.match(bye.text, /Goodbye/);
  assert.deepEqual(JSON.parse(bye.end.handoffData), { reason: 'done' });
  // every tool_call in history has its result right after it
  s.history.forEach((m, i) => m.tool_calls?.forEach((c, k) => assert.equal(s.history[i + 1 + k].tool_call_id, c.id)));
});

test('transfer with owner phone → reason transfer + summary', async () => {
  config.ownerPhone = '+15125550199';
  try {
    const s = createSession({ callSid: 'C2', from: '+1', mode: 'customer' }, stubTools());
    const r = await say(s, 'my sink leaks, let me talk to a human');
    const d = JSON.parse(r.end.handoffData);
    assert.equal(d.reason, 'transfer');
    assert.match(d.summary, /sink leaks/);
  } finally { config.ownerPhone = undefined; }
});

test('transfer without owner phone → callback line, handoff.summary event, reason callback', async () => {
  const ev = events();
  const s = createSession({ callSid: 'C2b', from: '+1', mode: 'customer' }, stubTools());
  const r = await say(s, 'let me talk to a human');
  assert.equal(JSON.parse(r.end.handoffData).reason, 'callback');
  assert.match(r.text, /call you back/);
  assert.doesNotMatch(r.text, /Connecting/);
  assert.ok(ev.list.some((e) => e.type === 'handoff.summary' && e.callSid === 'C2b' && e.summary));
  ev.off();
});

test('isClosing: pure sign-offs only', () => {
  for (const t of ["thanks, that's all", 'Okay thank you so much, bye!', 'no that is all']) assert.ok(isClosing(t), t);
  for (const t of ['thanks, how long until they get here?', 'thanks, also my toilet is clogged', 'hello']) assert.ok(!isClosing(t), t);
});

test('max tool rounds with nothing spoken → short fallback line', async () => {
  const llm = async function* () { yield { type: 'tool_calls', calls: [{ id: String(Math.random()), name: 'check_service_area', arguments: '{"zip":"78701"}' }] }; };
  const s = createSession({ callSid: 'C9', from: '+1', mode: 'customer' }, { ...stubTools(), llm });
  const r = await say(s, '78701');
  assert.match(r.text, /Sorry for the wait/);
  assert.equal(r.out.at(-1).last, true);
});

test('gas → 911 line, no tools', async () => {
  const t = stubTools();
  const s = createSession({ callSid: 'C3', from: '+1', mode: 'customer' }, t);
  assert.match((await say(s, 'I smell gas in the kitchen')).text, /nine one one/);
  assert.equal(t.calls.length, 0);
});

test('tech mode → accept_job with jobId and ETA', async () => {
  const t = stubTools();
  const s = createSession({ callSid: 'C4', from: '+1', mode: 'tech', params: { jobId: 'J7' } }, t);
  assert.match(getGreeting('tech', { jobId: 'nope' }), /emergency job/);
  const r = await say(s, 'Yes, I can be there in 25 minutes');
  assert.deepEqual(t.calls[0].input, { job_id: 'J7', eta_minutes: 25 });
  assert.match(r.text, /Drive safe/);
  assert.deepEqual(JSON.parse(r.end.handoffData), { reason: 'done' });
});

test('thanks before any booking does not end the call', async () => {
  const s = createSession({ callSid: 'C8', from: '+1', mode: 'customer' }, stubTools());
  assert.equal((await say(s, 'thanks')).end, undefined);
});

test('interrupt aborts the stream and keeps only the spoken part', async () => {
  const ev = events();
  let s;
  const llm = async function* ({ signal }) {
    for (const w of ['Turn the valve ', 'clockwise, ', 'all the way ', 'until it stops.']) {
      if (signal.aborted) return;
      yield { type: 'text', delta: w, provider: 'x' };
      if (w === 'all the way ') s.onInterrupt('Turn the valve clockwise'); // buffered, unflushed text must be dropped
      await new Promise((r) => setImmediate(r));
    }
    yield { type: 'tool_calls', calls: [] };
  };
  s = createSession({ callSid: 'C5', from: '+1', mode: 'customer' }, { ...stubTools(), llm });
  const r = await say(s, 'how?');
  assert.equal(s.history.at(-1).content, 'Turn the valve clockwise');
  assert.ok(!r.text.includes('until it stops'));
  assert.ok(!r.out.some((m) => m.last)); // no last:true after barge-in
  assert.ok(!r.out.some((m) => m.token?.includes('all the way'))); // nothing sent after the interrupt
  assert.ok(ev.list.some((e) => e.type === 'agent.interrupted' && e.text === 'Turn the valve clockwise'));
  ev.off();
});

test('fallback: first provider 429 → second used, llm.fallback published', async () => {
  const ev = events();
  const seen = [];
  let geminiBody;
  const fetchImpl = async (url, { body }) => {
    seen.push(url);
    if (url.startsWith('https://b')) geminiBody = JSON.parse(body);
    if (url.startsWith('https://a')) return { ok: false, status: 429 };
    return sse([chunk({ content: 'Hello' }), 'data: [DONE]\n\n']);
  };
  const providers = [{ name: 'groq', baseUrl: 'https://a' }, { name: 'gemini', baseUrl: 'https://b' }];
  const llm = (args) => streamChat({ ...args, providers, fetchImpl });
  const s = createSession({ callSid: 'C6', from: '+1', mode: 'customer' }, { ...stubTools(), llm });
  assert.equal((await say(s, 'hi')).text, 'Hello');
  assert.equal(seen.length, 2);
  assert.equal(geminiBody.reasoning_effort, 'none');
  assert.ok(ev.list.some((e) => e.type === 'llm.fallback' && e.from === 'groq' && e.to === 'gemini' && /429/.test(e.reason)));
  assert.ok(ev.list.some((e) => e.type === 'latency' && e.provider === 'gemini'));
  ev.off();
});

test('first-token timeout → next provider', async () => {
  const hang = (url, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))));
  const fetchImpl = (url, opts) => (url.startsWith('https://a') ? hang(url, opts) : sse([chunk({ content: 'ok' })]));
  const out = [];
  for await (const e of streamChat({ messages: [], providers: [{ name: 'a', baseUrl: 'https://a' }, { name: 'b', baseUrl: 'https://b' }], fetchImpl, firstTokenMs: 20 })) out.push(e);
  assert.equal(out[0].provider, 'b');
});

test('all providers fail → canned line, call continues; "person" then transfers', async () => {
  const fetchImpl = async () => { throw new Error('network down'); };
  const llm = (args) => streamChat({ ...args, providers: [{ name: 'groq', baseUrl: 'https://a' }], fetchImpl });
  const s = createSession({ callSid: 'C7', from: '+1', mode: 'customer' }, { ...stubTools(), llm });
  const r = await say(s, 'my pipe burst');
  assert.match(r.text, /connect you to a person/);
  assert.equal(r.out.at(-1).last, true);
  const r2 = await say(s, 'a person please');
  assert.equal(JSON.parse(r2.end.handoffData).reason, 'callback');
});

test('SSE parser joins fragmented tool-call arguments across byte splits', async () => {
  const raw = chunk({ content: 'One sec.' })
    + chunk({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'check_service_area', arguments: '{"zi' } }] })
    + chunk({ tool_calls: [{ index: 0, function: { arguments: 'p":"787' } }] })
    + chunk({ tool_calls: [{ index: 1, id: 'c2', function: { name: 'send_sms', arguments: '{}' } }] })
    + chunk({ tool_calls: [{ index: 0, function: { arguments: '01"}' } }] }) + 'data: [DONE]\n\n';
  const bytes = new TextEncoder().encode(raw);
  const parts = [bytes.slice(0, 7), bytes.slice(7, 90), bytes.slice(90)];
  const out = [];
  for await (const e of readCompletion(parseSSE(parts))) out.push(e);
  assert.deepEqual(out[0], { type: 'text', delta: 'One sec.' });
  assert.deepEqual(out[1].calls, [
    { id: 'c1', name: 'check_service_area', arguments: '{"zip":"78701"}' },
    { id: 'c2', name: 'send_sms', arguments: '{}' },
  ]);
});

test('history trimming never starts on an orphaned tool result', () => {
  const h = [
    { role: 'user', content: '1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a' }, { id: 'b' }] },
    { role: 'tool', tool_call_id: 'a', content: '{}' },
    { role: 'tool', tool_call_id: 'b', content: '{}' },
    { role: 'assistant', content: 'done' },
  ];
  assert.deepEqual(trimHistory(h, 3), [h[4]]);
  assert.deepEqual(trimHistory(h, 4), h.slice(1));
  assert.deepEqual(trimHistory(h, 10), h);
});

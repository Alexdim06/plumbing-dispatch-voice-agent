import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { publish } from '../src/events.js';
import { _resetBudget } from '../src/budget.js';
import * as twiml from '../src/twiml.js';
import { createServer, twilioSignature, validSignature, maskPhones } from '../src/server.js';

test('twiml: inbound/tech/handoff/refused and escaping', () => {
  const x = twiml.inbound('Hi <there> & "you"');
  assert.match(x, /^<\?xml/);
  assert.match(x, /<Connect action="\/voice\/handoff"><ConversationRelay url="wss:\/\/[^"]+\/relay\?mode=customer"/);
  assert.match(x, /welcomeGreeting="Hi &lt;there&gt; &amp; &quot;you&quot;"/);
  assert.match(x, /interruptible="any"/);
  const t = twiml.tech('job', 'J<1>');
  assert.match(t, /mode=tech/);
  assert.match(t, /<Parameter name="jobId" value="J&lt;1&gt;"\/>/);
  assert.match(twiml.handoff(JSON.stringify({ reason: 'transfer' }), '+1555&'), /<Dial timeLimit="120">\+1555&amp;<\/Dial>/);
  assert.match(twiml.handoff(JSON.stringify({ reason: 'transfer' }), undefined), /<Hangup\/>/);
  assert.match(twiml.handoff('not json', '+1555'), /<Hangup\/>/);
  assert.match(twiml.refused(), /<Say>.+<\/Say><Hangup\/>/);
});

test('twilio signature: docs vector, timing-safe validation', () => {
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' };
  assert.equal(twilioSignature('12345', url, params), '0/KCTR6DLpKmkAf8muzZqo1nDgQ=');
  assert.equal(validSignature('12345', url, params, '0/KCTR6DLpKmkAf8muzZqo1nDgQ='), true);
  assert.equal(validSignature('12345', url, { ...params, Digits: '9' }, '0/KCTR6DLpKmkAf8muzZqo1nDgQ='), false);
  assert.equal(validSignature('12345', url, params, undefined), false);
});

let server, base;
before(async () => {
  server = createServer();
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });

test('/voice/inbound connects, then refuses after the per-number cap', async () => {
  _resetBudget();
  for (let i = 0; i < config.maxCallsPerNumberPerDay; i++) {
    const r = await post('/voice/inbound', { From: '+15550001', CallSid: 'CA' + i });
    assert.equal(r.headers.get('content-type'), 'text/xml');
    assert.match(await r.text(), /<ConversationRelay/);
  }
  const r = await post('/voice/inbound', { From: '+15550001' });
  assert.match(await r.text(), /<Hangup\/>/);
});

test('/voice/tech and /voice/handoff', async () => {
  assert.match(await (await post('/voice/tech?jobId=J9', {})).text(), /<Parameter name="jobId" value="J9"\/>/);
  assert.match(await (await post('/voice/handoff', { HandoffData: '{"reason":"max-duration"}' })).text(), /<Hangup\/>/);
});

test('/health, / and SSE /events', async () => {
  const h = await (await fetch(base + '/health')).json();
  assert.equal(h.ok, true);
  assert.equal(h.mock, true);
  assert.ok('calls' in h.budget);
  assert.match(await (await fetch(base + '/')).text(), /EventSource\('\/events'/);

  const ac = new AbortController();
  const r = await fetch(base + '/events', { signal: ac.signal });
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  const reader = r.body.getReader();
  let text = '';
  setTimeout(() => publish('call.start', { callSid: 'CAsse' }), 20);
  while (!text.includes('CAsse')) text += new TextDecoder().decode((await reader.read()).value);
  ac.abort();
  assert.match(text, /data: \{"type":"call.start"/);
});

test('/voice/* returns 403 on bad signature when not mock, 200 on good', async () => {
  const saved = { m: config.mockTwilio, t: config.twilio.authToken };
  Object.assign(config, { mockTwilio: false }); config.twilio.authToken = 'tok';
  try {
    assert.equal((await post('/voice/handoff', { HandoffData: '{}' })).status, 403);
    const sig = twilioSignature('tok', config.publicUrl + '/voice/handoff', { HandoffData: '{}' });
    const r = await fetch(base + '/voice/handoff', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: 'HandoffData=%7B%7D' });
    assert.equal(r.status, 200);
  } finally { config.mockTwilio = saved.m; config.twilio.authToken = saved.t; }
});

test('/relay WebSocket upgrade: 403 on bad signature when not mock, opens on good', async () => {
  const { default: WebSocket } = await import('ws');
  const saved = { m: config.mockTwilio, t: config.twilio.authToken };
  config.mockTwilio = false; config.twilio.authToken = 'tok';
  const wsUrl = `ws://127.0.0.1:${server.address().port}/relay?mode=customer`;
  const open = (headers) => new Promise((resolve) => {
    const ws = new WebSocket(wsUrl, { headers });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  try {
    assert.equal(await open({ 'X-Twilio-Signature': 'bad' }), 403);
    const sig = twilioSignature('tok', `wss://${new URL(config.publicUrl).host}/relay?mode=customer`, {});
    assert.equal(await open({ 'X-Twilio-Signature': sig }), 'open');
  } finally { config.mockTwilio = saved.m; config.twilio.authToken = saved.t; }
});

test('/health has counts only, no caller numbers', async () => {
  _resetBudget();
  await post('/voice/inbound', { From: '+15557654321' });
  const text = await (await fetch(base + '/health')).text();
  assert.doesNotMatch(text, /5557654321|perNumber/);
  assert.equal(JSON.parse(text).budget.numbers, 1);
});

test('maskPhones keeps last 4 digits; /events masks; missing auth token → 403 not 500', async () => {
  assert.equal(maskPhones('call +1 (555) 765-4321 now, zip 78704'), 'call ***4321 now, zip 78704');
  const ac = new AbortController();
  const r = await fetch(base + '/events', { signal: ac.signal });
  const reader = r.body.getReader();
  setTimeout(() => publish('sms.sent', { to: '+15557654321', body: 'Tech calls from +15551112222' }), 20);
  let text = '';
  while (!text.includes('sms.sent')) text += new TextDecoder().decode((await reader.read()).value);
  ac.abort();
  assert.doesNotMatch(text, /5557654321|5551112222/);
  assert.match(text, /\*\*\*4321/);

  const saved = config.mockTwilio; config.mockTwilio = false;
  try { assert.equal((await post('/voice/inbound', { From: '+1' })).status, 403); } finally { config.mockTwilio = saved; }
  assert.equal(validSignature(undefined, 'https://x', {}, 'abc'), false);
});

test('DASHBOARD_TOKEN protects / and /events', async () => {
  config.dashboardToken = 'sekret';
  try {
    assert.equal((await fetch(base + '/')).status, 401);
    assert.equal((await fetch(base + '/events?token=nope')).status, 401);
    assert.equal((await fetch(base + '/?token=sekret')).status, 200);
    const ac = new AbortController();
    assert.equal((await fetch(base + '/events?token=sekret', { signal: ac.signal })).status, 200);
    ac.abort();
    assert.equal((await fetch(base + '/health')).status, 200);
  } finally { config.dashboardToken = undefined; }
});

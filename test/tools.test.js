import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { bus } from '../src/events.js';
import { _resetBudget } from '../src/budget.js';
import { toolDefinitions, techToolDefinitions, runTool, getJob, _resetJobs, company } from '../src/tools/index.js';

const events = [];
bus.on('event', (e) => events.push(e));
const of = (type) => events.filter((e) => e.type === type);
const CALLER = '+15125551234';
const ctx = { callSid: 'CAtest', from: CALLER, mode: 'customer' };
const jobInput = { customer_name: 'Pat Lee', phone: '(512) 555-1234', address: '12 Elm St', zip: '78704',
  issue_type: 'burst_pipe', urgency: 'emergency', water_shut_off: true, notes: 'kitchen' };
const newJob = async () => (await runTool('create_job', jobInput, ctx)).job_id;

beforeEach(() => { events.length = 0; _resetBudget(); _resetJobs(); config.mockTwilio = true; });

test('schemas are valid and every tool runs', async () => {
  const names = [...toolDefinitions, ...techToolDefinitions].map((t) => {
    assert.equal(t.type, 'function');
    const p = t.function.parameters;
    assert.equal(p.type, 'object');
    assert.equal(p.additionalProperties, false);
    for (const r of p.required) assert.ok(p.properties[r], `${t.function.name}.${r}`);
    return t.function.name;
  });
  assert.equal(names.length, 8);
  for (const n of names) await assert.rejects(runTool(n, {}, ctx), /missing/); // known tool, validation runs
  await assert.rejects(runTool('nope', {}, ctx), /Unknown tool/);
});

test('service area and prices', async () => {
  assert.deepEqual(await runTool('check_service_area', { zip: '78704' }), { in_area: true, zip: '78704', city: 'Austin' });
  assert.equal((await runTool('check_service_area', { zip: '10001' })).in_area, false);
  await assert.rejects(runTool('check_service_area', { zip: '7870' }), /zip/);
  const p = await runTool('get_price_estimate', { issue_type: 'leak', urgency: 'standard' });
  assert.equal(p.visit_fee, company.visit_fee.standard);
  assert.deepEqual([p.range_low, p.range_high], company.prices.leak.standard);
  await assert.rejects(runTool('get_price_estimate', { issue_type: 'fire', urgency: 'standard' }), /one of/);
});

test('create_job validation', async () => {
  await assert.rejects(runTool('create_job', { ...jobInput, zip: 'abcde' }, ctx), /zip/);
  await assert.rejects(runTool('create_job', { ...jobInput, water_shut_off: 'yes' }, ctx), /boolean/);
  await assert.rejects(runTool('create_job', { ...jobInput, phone: '123' }, ctx), /phone/);
  await assert.rejects(runTool('create_job', { ...jobInput, extra: 1 }, ctx), /unknown field/);
  const id = await newJob();
  assert.equal(getJob(id).phone, CALLER);
  assert.equal(of('job.updated').length, 1);
});

test('dispatch → dispatch.call; accept → SMS with ETA', async () => {
  const id = await newJob();
  const r = await runTool('dispatch_technician', { job_id: id }, ctx);
  assert.deepEqual(r, { status: 'calling', tech_name: company.techs[0].name });
  await new Promise((ok) => setImmediate(ok));
  assert.equal(of('dispatch.call')[0].jobId, id);
  const a = await runTool('accept_job', { job_id: id, eta_minutes: '35' }, { mode: 'tech', jobId: id });
  assert.equal(a.status, 'assigned');
  const s = of('sms.sent')[0];
  assert.equal(s.to, CALLER);
  assert.match(s.body, new RegExp(`${company.techs[0].name} is on the way, about 35 minutes`));
  await assert.rejects(runTool('accept_job', { job_id: 'J9', eta_minutes: 5 }, {}), /Unknown job_id/);
});

test('decline → next tech; roster exhausted → fallback SMS', async () => {
  const id = await newJob();
  await runTool('dispatch_technician', { job_id: id }, ctx);
  for (let i = 1; i < company.techs.length; i++) {
    const r = await runTool('decline_job', { job_id: id, reason: 'busy' }, {});
    assert.equal(r.next.tech_name, company.techs[i].name);
  }
  config.ownerPhone = '+15125559999';
  const last = await runTool('decline_job', { job_id: id, reason: 'busy' }, {});
  assert.equal(last.status, 'unassigned');
  assert.deepEqual(of('sms.sent').map((e) => e.to), [CALLER, '+15125559999']);
  assert.equal(getJob(id).declined.length, company.techs.length);
});

test('budget refusal returns {skipped:"budget"}', async () => {
  const id = await newJob();
  for (let i = 0; i < config.maxCallsPerDay; i++) await runTool('dispatch_technician', { job_id: id }, ctx);
  assert.deepEqual(await runTool('dispatch_technician', { job_id: id }, ctx), { skipped: 'budget' });
  assert.equal(of('dispatch.call').at(-1).skipped, 'budget');
  for (let i = 0; i < config.maxSmsPerDay; i++) await runTool('send_sms', { to: CALLER, body: 'hi' }, ctx);
  assert.deepEqual(await runTool('send_sms', { to: CALLER, body: 'hi' }, ctx), { skipped: 'budget' });
});

test('send_sms only to caller or job customer', async () => {
  await assert.rejects(runTool('send_sms', { to: '+15125550000', body: 'x' }, ctx), /only text/);
});

test('real Twilio path builds correct requests; HTTP error → {error}', async (t) => {
  Object.assign(config, { mockTwilio: false, publicUrl: 'https://demo.example', techPhone: '+15125557777' });
  Object.assign(config.twilio, { accountSid: 'ACx', authToken: 'tok', phoneNumber: '+15125550100' });
  const calls = [];
  let reply = { ok: true, status: 201, json: async () => ({ sid: 'SID1' }) };
  t.mock.method(globalThis, 'fetch', async (url, opts) => { calls.push({ url, opts }); return reply; });

  const id = await newJob();
  await runTool('dispatch_technician', { job_id: id }, ctx);
  const c = calls[0];
  assert.equal(c.url, 'https://api.twilio.com/2010-04-01/Accounts/ACx/Calls.json');
  assert.equal(c.opts.method, 'POST');
  assert.equal(c.opts.headers.Authorization, `Basic ${Buffer.from('ACx:tok').toString('base64')}`);
  assert.equal(c.opts.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(c.opts.body), { To: '+15125557777', From: '+15125550100',
    Url: `https://demo.example/voice/tech?jobId=${id}`, TimeLimit: String(config.maxCallSeconds), Timeout: '25' });

  assert.deepEqual(await runTool('send_sms', { to: CALLER, body: 'hello' }, ctx), { sent: true, sid: 'SID1' });
  assert.equal(calls[1].url, 'https://api.twilio.com/2010-04-01/Accounts/ACx/Messages.json');
  assert.deepEqual(Object.fromEntries(calls[1].opts.body), { To: CALLER, From: '+15125550100', Body: 'hello' });

  reply = { ok: false, status: 400, json: async () => ({ message: 'bad To' }) };
  assert.deepEqual(await runTool('send_sms', { to: CALLER, body: 'x' }, ctx), { error: 'bad To' });
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  assert.match((await runTool('send_sms', { to: CALLER, body: 'x' }, ctx)).error, /offline/);
});

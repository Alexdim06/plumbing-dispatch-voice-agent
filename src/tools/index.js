// Tools for the agent (contract: src/CONTRACTS.md "B → C"). Twilio REST via fetch, or mock.
import { readFileSync } from 'node:fs';
import { config } from '../config.js';
import { publish } from '../events.js';
import { canCall, canSms } from '../budget.js';

export const company = JSON.parse(readFileSync(new URL('../data/company.json', import.meta.url), 'utf8'));
const ISSUES = Object.keys(company.prices);
const URGENCY = ['emergency', 'standard'];

const fn = (name, description, properties, required = Object.keys(properties)) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const str = (description, extra) => ({ type: 'string', description, ...extra });
const jobId = str('Job ID, e.g. J1001');

export const toolDefinitions = [
  fn('check_service_area', 'Check if a ZIP code is in our service area.', { zip: str('5-digit US ZIP', { pattern: '^\\d{5}$' }) }),
  fn('get_price_estimate', 'Visit fee and price range for an issue.', {
    issue_type: str('Issue', { enum: ISSUES }), urgency: str('Urgency', { enum: URGENCY }) }),
  fn('create_job', 'Create a service job once all details are collected.', {
    customer_name: str('Full name'), phone: str('Callback phone'), address: str('Street address'),
    zip: str('5-digit ZIP', { pattern: '^\\d{5}$' }), issue_type: str('Issue', { enum: ISSUES }),
    urgency: str('Urgency', { enum: URGENCY }), water_shut_off: { type: 'boolean', description: 'Main water is off' },
    notes: str('Short details'),
  }, ['customer_name', 'phone', 'address', 'zip', 'issue_type', 'urgency', 'water_shut_off']),
  fn('dispatch_technician', 'Call the on-call technician for a job. Returns at once.', { job_id: jobId }),
  fn('send_sms', 'Text the caller.', { to: str('Phone number'), body: str('Message, under 300 chars') }),
  fn('transfer_to_human', 'Transfer the call to a person.', { reason: str('Why') }),
];
export const techToolDefinitions = [
  fn('accept_job', 'Technician accepts the job.', { job_id: jobId, eta_minutes: { type: 'integer', minimum: 1, maximum: 480, description: 'Minutes to arrive' } }),
  fn('decline_job', 'Technician declines the job.', { job_id: jobId, reason: str('Why') }),
];
const schemas = Object.fromEntries([...toolDefinitions, ...techToolDefinitions].map((t) => [t.function.name, t.function.parameters]));

function validate(name, input) {
  const s = schemas[name];
  if (!s) throw new Error(`Unknown tool: ${name}`);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`${name}: input must be an object`);
  const out = {};
  for (let [k, v] of Object.entries(input)) {
    const p = s.properties[k];
    if (!p) throw new Error(`${name}: unknown field "${k}"`);
    if (v === null || v === '') continue; // LLMs send null/"" for optional fields; required check below catches the rest
    if (p.type === 'integer' && /^\d+$/.test(v)) v = Number(v); // models often send numbers as strings
    if (p.type === 'integer' ? !Number.isInteger(v) : typeof v !== p.type) throw new Error(`${name}: "${k}" must be ${p.type}`);
    if (p.enum && !p.enum.includes(v)) throw new Error(`${name}: "${k}" must be one of ${p.enum.join(', ')}`);
    if (p.pattern && !new RegExp(p.pattern).test(v)) throw new Error(`${name}: "${k}" is invalid (${p.description})`);
    if (v < p.minimum || v > p.maximum) throw new Error(`${name}: "${k}" must be ${p.minimum}-${p.maximum}`);
    out[k] = v;
  }
  for (const k of s.required) if (out[k] === undefined) throw new Error(`${name}: missing "${k}"`);
  return out;
}

// US numbers only: "(512) 555-0142" → "+15125550142". Non-US must already be E.164.
function e164(phone) {
  const d = String(phone).replace(/[^\d+]/g, '');
  const n = /^\d{10}$/.test(d) ? `+1${d}` : /^1\d{10}$/.test(d) ? `+${d}` : d;
  if (!/^\+\d{8,15}$/.test(n)) throw new Error(`Invalid phone number: ${phone}`);
  return n;
}

// ---- Twilio REST (no SDK) ----
let mockSeq = 0;
async function twilio(resource, params, prefix) {
  if (config.mockTwilio) return { sid: `${prefix}mock${++mockSeq}`, mock: true };
  const { accountSid, authToken } = config.twilio;
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/${resource}.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok ? { sid: data.sid } : { error: data.message || `Twilio HTTP ${res.status}` };
  } catch (e) {
    return { error: `Twilio request failed: ${e.message}` };
  }
}

async function sms(to, body, callSid) {
  if (!canSms()) { publish('sms.sent', { callSid, to, body, skipped: 'budget' }); return { skipped: 'budget' }; }
  const r = await twilio('Messages', { To: to, From: config.twilio.phoneNumber, Body: body }, 'SM');
  publish(r.error ? 'error' : 'sms.sent', { callSid, to, body, ...r });
  return r.error ? { error: r.error } : { sent: true, sid: r.sid };
}

// ---- Jobs (in memory) ----
// shortcut: jobs vanish on restart; fine for a demo, use a file/DB if jobs must survive deploys.
const jobs = new Map();
let nextId = 1001;
export const getJob = (id) => jobs.get(id);
export const _resetJobs = () => { jobs.clear(); nextId = 1001; };
function job(id) { const j = jobs.get(id); if (!j) throw new Error(`Unknown job_id: ${id}`); return j; }
function update(j, patch) { Object.assign(j, patch); publish('job.updated', { job: { ...j } }); return j; }

const techOf = (j) => company.techs[j.tech_index];
const techPhone = (t) => t.phone || config.techPhone;

// Places the outbound call to the current tech. Budget is checked synchronously; the REST call is not awaited.
function callTech(j, callSid) {
  const tech = techOf(j);
  const to = techPhone(tech);
  const budget = canCall(); // per-number cap is for inbound callers, not our own tech line
  if (!budget.ok) {
    publish('dispatch.call', { callSid, jobId: j.id, tech_name: tech.name, to, skipped: 'budget', reason: budget.reason });
    update(j, { status: 'dispatch_failed' });
    return { skipped: 'budget' };
  }
  update(j, { status: 'calling', tech_name: tech.name });
  twilio('Calls', { To: to, From: config.twilio.phoneNumber, Url: `${config.publicUrl}/voice/tech?jobId=${j.id}`,
    TimeLimit: String(config.maxCallSeconds), Timeout: '25' }, 'CA').then((r) => {
    publish(r.error ? 'error' : 'dispatch.call', { callSid, jobId: j.id, tech_name: tech.name, to, ...r });
    if (r.error) update(j, { status: 'dispatch_failed' });
  });
  return { status: 'calling', tech_name: tech.name };
}

const handlers = {
  check_service_area({ zip }) {
    const city = Object.keys(company.service_area).find((c) => company.service_area[c].includes(zip));
    return city ? { in_area: true, zip, city } : { in_area: false, zip };
  },
  get_price_estimate({ issue_type, urgency }) {
    const [low, high] = company.prices[issue_type][urgency];
    return { issue_type, urgency, visit_fee: company.visit_fee[urgency], range_low: low, range_high: high,
      currency: 'USD', note: 'Estimate only; final price after on-site diagnosis.' };
  },
  create_job(input) {
    const j = { id: `J${nextId++}`, ...input, phone: e164(input.phone), status: 'new', tech_index: 0, created_at: Date.now() };
    jobs.set(j.id, j);
    publish('job.updated', { job: { ...j } });
    return { job_id: j.id, status: j.status };
  },
  dispatch_technician({ job_id }, ctx) { return callTech(job(job_id), ctx.callSid); },
  send_sms({ to, body }, ctx) {
    const n = e164(to);
    // Only the caller or a job's customer may be texted, so a prompt can't make us spam arbitrary numbers.
    const allowed = (ctx.from && e164(ctx.from) === n) || [...jobs.values()].some((j) => j.phone === n);
    if (!allowed) throw new Error('send_sms: can only text the caller or a job customer');
    return sms(n, body, ctx.callSid);
  },
  transfer_to_human({ reason }) { return { handoff: true, reason }; },
  async accept_job({ job_id, eta_minutes }, ctx) {
    const j = job(job_id);
    const tech = techOf(j);
    update(j, { status: 'assigned', tech_name: tech.name, eta_minutes });
    const r = await sms(j.phone, `${company.name}: ${tech.name} is on the way, about ${eta_minutes} minutes. Job ${j.id}.`, ctx.callSid);
    return { status: 'assigned', customer_sms: r };
  },
  async decline_job({ job_id, reason }, ctx) {
    const j = job(job_id);
    update(j, { declined: [...(j.declined || []), { tech: techOf(j).name, reason }] });
    if (j.tech_index + 1 < company.techs.length) {
      update(j, { tech_index: j.tech_index + 1 });
      return { status: 'declined', next: callTech(j, ctx.callSid) };
    }
    update(j, { status: 'unassigned' });
    const customer = await sms(j.phone, `${company.name}: all technicians are busy right now. The owner will call you back shortly about job ${j.id}.`, ctx.callSid);
    const owner = config.ownerPhone
      ? await sms(config.ownerPhone, `UNASSIGNED job ${j.id}: ${j.issue_type} (${j.urgency}) at ${j.address} ${j.zip}. Customer ${j.customer_name} ${j.phone}.`, ctx.callSid)
      : { skipped: 'no_owner_phone' };
    return { status: 'unassigned', fallback: { customer, owner } };
  },
};

export async function runTool(name, input, ctx = {}) {
  return handlers[name](validate(name, input), ctx);
}

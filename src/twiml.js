// TwiML builders. Pure functions returning XML strings; every interpolated value is escaped.
import { config } from './config.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const doc = (body) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;

function relay(mode, greeting, params = {}) {
  const url = `wss://${new URL(config.publicUrl).host}/relay?mode=${encodeURIComponent(mode)}`;
  const p = Object.entries(params).map(([k, v]) => `<Parameter name="${esc(k)}" value="${esc(v)}"/>`).join('');
  return doc(`<Connect action="/voice/handoff"><ConversationRelay url="${esc(url)}" welcomeGreeting="${esc(greeting)}"`
    + ` language="en-US" ttsProvider="Google" voice="en-US-Journey-O" interruptible="any" reportInputDuringAgentSpeech="any">`
    + `${p}</ConversationRelay></Connect>`);
}

export const inbound = (greeting) => relay('customer', greeting);
export const tech = (greeting, jobId) => relay('tech', greeting, { jobId });

// handoffData is the JSON string our relay/agent sent with {type:'end'}; transfer = { reason: 'transfer' }.
export function handoff(handoffData, ownerPhone = config.ownerPhone) {
  let d = {};
  try { d = JSON.parse(handoffData || '{}') || {}; } catch {}
  if (d.reason === 'transfer' && ownerPhone) return doc(`<Say>Connecting you to a person now.</Say><Dial timeLimit="120">${esc(ownerPhone)}</Dial>`);
  return doc('<Hangup/>');
}

export const refused = () => doc('<Say>Sorry, this line cannot take more calls right now. Please try again later. Goodbye.</Say><Hangup/>');

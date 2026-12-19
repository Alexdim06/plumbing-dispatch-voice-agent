// Twilio ConversationRelay WebSocket handler: one socket = one call.
// In: setup, prompt, interrupt, dtmf, error. Out: {type:'text', token, last}, {type:'end', handoffData}.
import { config } from './config.js';
import { publish } from './events.js';
import { addCallSeconds } from './budget.js';

const loadAgent = async () => (await import('./agent/index.js')).createSession;

export function handleRelay(ws, { mode = 'customer', createSession, setupTimeoutMs = 10000 } = {}) {
  const started = Date.now();
  let callSid, session, timer, ended = false;
  let ready = null; // promise of the session, set on setup
  const noSetup = setTimeout(() => { if (!ready) ws.close(); }, setupTimeoutMs);

  const send = (msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const end = (reason) => {
    if (ended) return;
    ended = true;
    send({ type: 'end', handoffData: JSON.stringify({ reason }) });
    ws.close();
  };

  ws.on('message', async (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return publish('error', { callSid, where: 'relay', message: 'malformed JSON' }); }
    try {
      if (m.type === 'setup' && !ready) {
        callSid = m.callSid;
        const params = m.customParameters || {};
        publish('call.start', { callSid, from: m.from, mode, params });
        timer = setTimeout(() => end('max-duration'), config.maxCallSeconds * 1000);
        ready = (async () => {
          const create = createSession || await loadAgent();
          return (session = await create({ callSid, from: m.from, mode, params }));
        })();
        await ready;
      } else if (m.type === 'prompt' && m.last !== false && ready) {
        const s = await ready;
        await s.onPrompt(m.voicePrompt || '', (out) => {
          if (ended) return;
          if (out.type === 'end') { ended = true; send(out); return ws.close(); }
          send(out);
        });
      } else if (m.type === 'interrupt' && ready) {
        (await ready).onInterrupt(m.utteranceUntilInterrupt || '');
      } else if (m.type === 'dtmf' && ready) {
        (await ready).onDtmf?.(m.digit);
      } else if (m.type === 'error') {
        publish('error', { callSid, where: 'twilio', message: m.description });
      }
    } catch (err) {
      publish('error', { callSid, where: 'relay', message: err.message });
    }
  });

  ws.on('error', (err) => publish('error', { callSid, where: 'relay-ws', message: err.message }));
  ws.on('close', () => {
    clearTimeout(timer); clearTimeout(noSetup);
    const seconds = Math.round((Date.now() - started) / 1000);
    addCallSeconds(seconds);
    try { session?.close(); } catch {}
    publish('call.end', { callSid, mode, seconds });
  });
}

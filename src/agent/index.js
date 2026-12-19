// Agent brain (contract: src/CONTRACTS.md "A → B"): streams replies, runs the tool loop, handles barge-in.
import { readFileSync } from 'node:fs';
import { config } from '../config.js';
import { publish } from '../events.js';
import { streamChat } from './llm.js';
import { mockStreamChat } from './mock-llm.js';
import * as toolsModule from '../tools/index.js';

const prompt = (name) => readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8').trim();
const PROMPTS = { customer: prompt('customer'), tech: prompt('tech') };
const MAX_ROUNDS = 5; // LLM calls per caller turn (up to 4 tool rounds + the final spoken reply)
const STUCK = "Sorry for the wait. Could you say that once more?";
const CANNED = "Sorry, I'm having trouble on my end. I can connect you to a person, or have a plumber call you right back. Which would you like?";

export function getGreeting(mode, params = {}) {
  const company = toolsModule.company?.name || 'the plumbing company';
  if (mode !== 'tech') return `Thanks for calling ${company}, I'm the after-hours AI assistant. Is water leaking right now?`;
  const j = toolsModule.getJob?.(params.jobId);
  if (!j) return `Hi, this is ${company} dispatch with a new emergency job. Can you take it?`;
  const issue = String(j.issue_type).replace(/_/g, ' ');
  return `Hi, ${company} dispatch. Emergency ${issue} at ${j.address}, ZIP ${j.zip.split('').join(' ')}. `
    + `Water is ${j.water_shut_off ? 'already shut off' : 'still running'}, customer is ${j.customer_name}. Can you take it, and how many minutes out are you?`;
}

// Keep the last `max` messages, never starting on an orphaned tool result.
export function trimHistory(history, max = config.llm.maxHistory) {
  let start = Math.max(0, history.length - max);
  while (start < history.length && history[start].role === 'tool') start++;
  return history.slice(start);
}

// True only for a pure sign-off ("ok thanks, bye"), not "thanks, how long until they get here?".
export function isClosing(text) {
  if (text.includes('?') || !/\b(thanks|thank you|bye|goodbye|that's all|that is all|that's it|nothing else)\b/i.test(text)) return false;
  const rest = text.replace(/\b(ok(ay)?|great|perfect|alright|all right|cool|no|nope|so much|very much|thanks|thank you|bye|goodbye|that's all|that is all|that's it|nothing else|have a (good|great) (day|night)|you too)\b/gi, '');
  return !/[a-z0-9]/i.test(rest);
}

// Groq/Gemini reject empty assistant messages; send null content when only tool calls are present.
const forApi = (m) => (m.role === 'assistant' && m.tool_calls && !m.content ? { ...m, content: null } : m);

export function createSession({ callSid, from, mode = 'customer', params = {} }, deps = {}) {
  const tech = mode === 'tech';
  const llm = deps.llm || (config.mock ? mockStreamChat : streamChat);
  const runTool = deps.runTool || toolsModule.runTool;
  const tools = deps.tools || (tech ? toolsModule.techToolDefinitions : toolsModule.toolDefinitions);
  const ctx = { callSid, from, mode, jobId: params.jobId };
  const system = { role: 'system', content: `${PROMPTS[tech ? 'tech' : 'customer']}\n\nMode: ${mode}\nCaller phone: ${from || 'unknown'}\nHuman transfer: ${config.ownerPhone ? 'available' : 'not available, the team calls back'}${tech ? `\nJob ID: ${params.jobId}` : ''}` };
  const greeting = getGreeting(mode, params);
  const history = [{ role: 'assistant', content: greeting }];
  let ctrl = null;
  let busy = Promise.resolve();
  let booked = false; // a job was created on this call
  let jobId = params.jobId;

  // Transfer if a person can take the call, otherwise promise a callback. Always pass a short context summary.
  function handoff(send, reason, said) {
    const heard = history.filter((m) => m.role === 'user').slice(-3).map((m) => m.content).join(' / ');
    const summary = `${reason}. Caller ${from || 'unknown'}.${jobId ? ` Job ${jobId}.` : ''} Caller said: ${heard}`.slice(0, 300);
    const live = Boolean(config.ownerPhone);
    if (!live) publish('handoff.summary', { callSid, from, jobId, summary });
    // With a person, twiml.handoff says "Connecting you…" itself; without one, tell the caller what happens next.
    if (!live && !said) send({ type: 'text', token: "I can't reach a person right now, so our team will call you back shortly at this number.", last: true });
    send({ type: 'end', handoffData: JSON.stringify({ reason: live ? 'transfer' : 'callback', summary }) });
  }

  async function turn(text, send) {
    publish('caller.said', { callSid, text });
    history.push({ role: 'user', content: text });
    ctrl = new AbortController();
    const { signal } = ctrl;
    const t0 = Date.now();
    // End the call after this turn's spoken reply: tech answered, or customer says goodbye after booking.
    let endAfter = booked && isClosing(text);
    let spoken = '';
    let buf = '';
    let timed = false;
    const flush = () => { if (buf) send({ type: 'text', token: buf, last: false }); buf = ''; };
    const finish = () => {
      if (signal.aborted) buf = ''; // caller barged in: send nothing more
      flush();
      if (!signal.aborted) send({ type: 'text', token: '', last: true });
      if (spoken) publish('agent.said', { callSid, text: spoken });
    };

    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const messages = [system, ...trimHistory(history).map(forApi)];
        const cur = { role: 'assistant', content: '' }; // in history while streaming so onInterrupt can trim it
        history.push(cur);
        let calls = [];
        for await (const ev of llm({ messages, tools, signal, callSid })) {
          if (ev.type === 'text') {
            if (!timed) { timed = true; publish('latency', { callSid, ms: Date.now() - t0, provider: ev.provider }); }
            cur.content += ev.delta;
            spoken += ev.delta;
            buf += ev.delta;
            if (/[.!?,;:]\s*$/.test(buf)) flush(); // phrase-sized chunks for TTS
          } else if (ev.type === 'tool_calls') calls = ev.calls;
        }
        if (signal.aborted) return finish(); // onInterrupt already fixed history
        if (!calls.length) {
          if (!cur.content) history.pop();
          finish();
          if (endAfter) send({ type: 'end', handoffData: JSON.stringify({ reason: 'done' }) });
          return;
        }

        cur.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' } }));
        for (const c of calls) {
          let args = {};
          try { args = JSON.parse(c.arguments || '{}'); } catch {}
          publish('tool.call', { callSid, name: c.name, input: args });
          let result;
          try { result = await runTool(c.name, args, ctx); } catch (e) { result = { error: e.message }; }
          if (!result?.error && c.name === 'create_job') { booked = true; jobId = result?.job_id || jobId; }
          if (!result?.error && /^(accept|decline)_job$/.test(c.name)) endAfter = true;
          publish('tool.result', result?.error ? { callSid, name: c.name, error: result.error } : { callSid, name: c.name, result });
          // Always record the result (tools have side effects) so no tool_call is left unanswered.
          history.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result ?? {}) });
          if (result?.handoff) {
            finish();
            return handoff(send, args.reason || 'caller asked for a person', spoken);
          }
        }
        if (signal.aborted) return finish();
      }
      if (!spoken) { history.push({ role: 'assistant', content: STUCK }); buf = spoken = STUCK; } // hit MAX_ROUNDS in silence
      finish();
    } catch (e) {
      if (signal.aborted) return finish();
      publish('error', { callSid, where: 'agent', message: e.message });
      if (history.at(-1).role === 'assistant' && !history.at(-1).content && !history.at(-1).tool_calls) history.pop();
      if (spoken) return finish(); // part of a reply already went out; let the caller respond
      // All providers down: keep the call useful without an LLM.
      if (/person|human|transfer|someone/i.test(text)) return handoff(send, 'caller asked for a person (assistant unavailable)', '');
      history.push({ role: 'assistant', content: CANNED });
      buf = spoken = CANNED;
      finish();
    }
  }

  return {
    greeting,
    history, // exposed for tests and debugging
    async onPrompt(text, send) {
      ctrl?.abort(); // a new utterance supersedes any reply still streaming
      const prev = busy;
      let done;
      busy = new Promise((r) => { done = r; });
      await prev;
      try { await turn(text, send); } finally { done(); }
    },
    onInterrupt(utteranceUntilInterrupt = '') {
      ctrl?.abort();
      publish('agent.interrupted', { callSid, text: utteranceUntilInterrupt });
      const i = history.findLastIndex((m) => m.role === 'assistant' && (m.content || !m.tool_calls));
      if (i < 0) return;
      if (utteranceUntilInterrupt || history[i].tool_calls) history[i].content = utteranceUntilInterrupt;
      else history.splice(i, 1);
    },
    onDtmf() {},
    close() { ctrl?.abort(); },
  };
}

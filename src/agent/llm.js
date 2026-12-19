// OpenAI-compatible streaming chat over free tiers (Groq → Gemini), plain fetch + SSE.
// Yields { type:'text', delta, provider } ... then { type:'tool_calls', calls:[{id,name,arguments}], provider }.
import { config } from '../config.js';
import { publish } from '../events.js';

// SSE bytes → parsed JSON chunks.
export async function* parseSSE(body) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const bytes of body) {
    buf += dec.decode(bytes, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { yield JSON.parse(data); } catch { /* keep-alive or junk line */ }
    }
  }
}

// OpenAI chunks → text deltas + one final tool_calls event (argument fragments joined by index).
export async function* readCompletion(chunks) {
  const calls = [];
  for await (const c of chunks) {
    const d = c.choices?.[0]?.delta;
    if (!d) continue;
    if (d.content) yield { type: 'text', delta: d.content };
    for (const t of d.tool_calls || []) {
      const call = (calls[t.index ?? calls.length] ||= { id: '', name: '', arguments: '' });
      if (t.id) call.id = t.id;
      if (t.function?.name) call.name = t.function.name;
      if (t.function?.arguments) call.arguments += t.function.arguments;
    }
  }
  yield { type: 'tool_calls', calls: calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` })) };
}

export async function* streamChat({ messages, tools, signal, callSid, providers = config.llm.providers,
  fetchImpl = globalThis.fetch, firstTokenMs = 2500 }) {
  const errors = [];
  for (let i = 0; i < providers.length; i++) {
    const p = providers[i];
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, firstTokenMs);
    let yielded = false;
    try {
      const res = await fetchImpl(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.apiKey}` },
        body: JSON.stringify({ model: p.model, messages, tools: tools?.length ? tools : undefined,
          stream: true, max_tokens: config.llm.maxTokens,
          // Gemini 2.5 Flash thinks by default and can spend all of max_tokens on it.
          ...(p.name === 'gemini' && { reasoning_effort: 'none' }) }),
        signal: ctrl.signal,
      });
      // Any non-2xx (429, 5xx, Groq's 400 tool_use_failed) → next provider.
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const tap = async function* (it) { for await (const x of it) { clearTimeout(timer); yield x; } };
      for await (const ev of readCompletion(tap(parseSSE(res.body)))) {
        yielded = true;
        yield { ...ev, provider: p.name };
      }
      return;
    } catch (e) {
      if (signal?.aborted) return; // barge-in, not a failure
      if (yielded) throw e; // already spoke part of a reply; can't restart it on another provider
      const reason = timedOut ? 'first token timeout' : e.message;
      errors.push(`${p.name}: ${reason}`);
      publish('llm.fallback', { callSid, from: p.name, to: providers[i + 1]?.name || 'canned', reason });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
  throw new Error(`All LLM providers failed (${errors.join('; ') || 'none configured'})`);
}

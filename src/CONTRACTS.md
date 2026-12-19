# Interfaces between parts (do not change without telling the PM)

All code: Node 20+, ES modules. **Only dependency: `ws`.** No SDKs: LLM and Twilio REST are called with built-in `fetch`. Config only via `src/config.js`. Events only via `publish()` from `src/events.js`. Budget only via `src/budget.js`. Tests with `node:test`, run by `npm test` (MOCK=1). Everything must work with no keys (mock). No paid APIs (zero-cost rule): LLM = Groq free tier, fallback Gemini free tier, else mock.

## A → B: voice layer calls the agent — `src/agent/index.js`
```js
export function createSession({ callSid, from, mode, params })
// mode: 'customer' (inbound caller) | 'tech' (outbound dispatch call to technician)
// params: customParameters from ConversationRelay setup (e.g. { jobId } for tech mode)
// returns:
{
  greeting: string,                         // used as welcomeGreeting in TwiML (A may also call getGreeting(mode))
  async onPrompt(text, send),               // caller finished an utterance; stream reply:
                                            //   send({ type:'text', token, last:false }) per chunk, then send({ type:'text', token:'', last:true })
                                            //   send({ type:'end', handoffData: JSON string }) to end / hand off to a human
  onInterrupt(utteranceUntilInterrupt),     // caller barged in: abort current stream, keep only what was actually spoken in history
  onDtmf(digit),                            // optional
  close(),
}
export function getGreeting(mode, params)   // static text, no LLM call
```
B publishes: `caller.said`, `agent.said`, `agent.interrupted`, `latency` ({ ms, provider }), `tool.call`, `tool.result`, `llm.fallback` ({ from, to, reason }).

### B: LLM client — `src/agent/llm.js`
OpenAI-compatible `POST {baseUrl}/chat/completions` with `stream:true`, `tools`, `max_tokens: config.llm.maxTokens`, AbortSignal for barge-in. Try `config.llm.providers` in order; on 429/5xx/timeout (first token > 4 s) go to the next; if all fail, speak a short canned line and keep the call useful (offer transfer / take a callback). `config.mock` → scripted mock LLM that emits the same stream shape (text deltas + tool_calls) so the whole loop is tested without keys.

## B → C: agent calls the tools — `src/tools/index.js`
```js
export const toolDefinitions          // OpenAI "tools" format: [{ type:'function', function:{ name, description, parameters } }], mode 'customer'
export const techToolDefinitions      // same format, mode 'tech' (accept/decline the job)
export async function runTool(name, input, ctx) // ctx = { callSid, from, mode, jobId }
// returns a plain object (JSON-serialized into the role:'tool' message). Throws → B sends { error } as the tool result.
```
Tools (customer): `check_service_area(zip)`, `get_price_estimate(issue_type, urgency)`, `create_job({...})`, `dispatch_technician(job_id)` (places outbound call to the on-call tech; async, returns immediately), `send_sms(to, body)`, `transfer_to_human(reason)` (returns { handoff:true } — B then sends `end` with handoffData).
Tools (tech): `accept_job(job_id, eta_minutes)`, `decline_job(job_id, reason)` → on accept: SMS the customer with tech name + ETA; on decline: dispatch the next on-call tech.
Twilio REST via `fetch` + Basic auth (`/2010-04-01/Accounts/{sid}/Calls.json`, `/Messages.json`). Every outbound call checks `budget.canCall()`, every SMS `budget.canSms()`; refused → mock-style result `{ skipped:'budget' }` and an event, never a crash.
C publishes: `sms.sent`, `dispatch.call`, `job.updated` ({ job }).

## A owns HTTP
- `POST /voice/inbound` → `budget.canCall(From)`; refused → short `<Say>` + `<Hangup/>`. Else TwiML `<Connect action="/voice/handoff"><ConversationRelay url="wss://…/relay?mode=customer" …>`
- `POST /voice/tech?jobId=…` → same with mode=tech (C's dispatch uses `${config.publicUrl}/voice/tech?jobId=…` as the call URL)
- `POST /voice/handoff` → reads HandoffData; if `reason:'transfer'` → `<Dial timeLimit="120">` owner, else `<Hangup/>`. Call seconds are counted once, by the relay on socket close (`budget.addCallSeconds()`), not here
- Twilio signature check (HMAC-SHA1 with `node:crypto`) on `/voice/*` when not mock
- Hard call cap: close the relay socket after `config.maxCallSeconds`
- `GET /events` (SSE of the bus), `GET /` → `public/dashboard.html`, `GET /health` (also the keep-alive ping target)
- `POST /demo/call-me` (optional, for judges) — later

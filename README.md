# Plumbing Dispatch Voice Agent

An emergency voice dispatcher for plumbing companies. It answers when the owner cannot, helps the caller stop the water while still on the line, books the job with tool calls, calls the on-call technician and texts the customer. Built on Twilio ConversationRelay.

**Status:** work in progress. The whole flow runs in mock mode without any keys. Live calls and the hosted demo are coming soon.

## Run locally (no keys needed)

```bash
npm install
cp .env.example .env   # MOCK=1 by default
npm test
npm run dev            # dashboard on http://localhost:8080
npm run simulate       # text-only conversation simulator
```

## How it works

```mermaid
flowchart LR
  C[Caller] --> T[Twilio number]
  T -->|ConversationRelay| W[WebSocket /relay]
  W --> A[Agent: Groq or Gemini free tier]
  A --> X[Tools: service area, technician, price, job, SMS, outbound call, human handoff]
  X --> O[Outbound call to technician]
  W --> D[Live dashboard over SSE]
```

- Node.js 20+, one runtime dependency (`ws`).
- LLM: Groq free tier first, Gemini free tier as fallback, deterministic mock when no key is set.
- Cost guards in `src/budget.js`: per-call length, calls per number per day, total minutes, SMS per day.
- Secrets live in `.env` (git-ignored). See `.env.example`.

## Tests

`npm test` runs the Node test runner over `test/*.test.js` in mock mode.

## License

MIT, Aleksandar Dimitrov.

// Single place that reads env. Everything else imports from here.
const env = process.env;
const num = (v, d) => Number(v || d);
export const config = {
  // LLM: free tiers only (Groq first, Gemini fallback), both via OpenAI-compatible /chat/completions.
  llm: {
    providers: [
      { name: 'groq', baseUrl: 'https://api.groq.com/openai/v1', apiKey: env.GROQ_API_KEY,
        model: env.GROQ_MODEL || 'llama-3.3-70b-versatile' },
      { name: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL || 'gemini-2.5-flash' },
    ].filter((p) => p.apiKey),
    maxTokens: num(env.LLM_MAX_TOKENS, 160), // short spoken replies: fast and cheap on free-tier token limits
    maxHistory: num(env.LLM_MAX_HISTORY, 16), // messages kept per call (system prompt always kept)
  },
  get mock() { return env.MOCK === '1' || this.llm.providers.length === 0; },
  mockTwilio: env.MOCK === '1' || !env.TWILIO_ACCOUNT_SID,
  port: num(env.PORT, 8080),
  publicUrl: (env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),
  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID,
    authToken: env.TWILIO_AUTH_TOKEN,
    phoneNumber: env.TWILIO_PHONE_NUMBER,
  },
  techPhone: env.TECH_PHONE_NUMBER,
  ownerPhone: env.OWNER_PHONE_NUMBER,
  dashboardToken: env.DASHBOARD_TOKEN, // if set, / and /events require ?token=
  // Budget guards: the $25 promo code is the only Twilio money we have.
  maxCallSeconds: num(env.MAX_CALL_SECONDS, 240),
  maxCallsPerNumberPerDay: num(env.MAX_CALLS_PER_NUMBER_PER_DAY, 3),
  maxCallsPerDay: num(env.MAX_CALLS_PER_DAY, 30),
  maxTotalMinutes: num(env.MAX_TOTAL_MINUTES, 150), // all inbound+outbound minutes since start; above it calls are refused
  maxSmsPerDay: num(env.MAX_SMS_PER_DAY, 20),
};

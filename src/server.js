// HTTP + WebSocket entry point. Routes: see src/CONTRACTS.md "A owns HTTP".
import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { config } from './config.js';
import { bus } from './events.js';
import { canCall, budgetSnapshot } from './budget.js';
import { handleRelay } from './relay.js';
import * as twiml from './twiml.js';

const DASHBOARD = new URL('../public/dashboard.html', import.meta.url);

// Twilio request signature: base64(HMAC-SHA1(authToken, fullUrl + sorted key+value pairs)).
export function twilioSignature(authToken, url, params) {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return crypto.createHmac('sha1', authToken).update(data).digest('base64');
}
const safeEqual = (x, y) => {
  const a = Buffer.from(String(x)), b = Buffer.from(String(y ?? ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
// Missing auth token = reject (403), never throw.
export const validSignature = (authToken, url, params, signature) =>
  Boolean(authToken) && safeEqual(twilioSignature(authToken, url, params), signature);

// Phone-like digit runs (8+ chars) → last 4 digits only. Applied to everything /events emits.
export const maskPhones = (s) => s.replace(/\+?\d[\d\s().-]{6,}\d/g, (m) => '***' + m.replace(/\D/g, '').slice(-4));
const maskedJson = (e) => JSON.stringify(e, (_k, v) => (typeof v === 'string' ? maskPhones(v) : v));

async function greeting(mode, params) {
  // shortcut: fallback text while the agent module is missing or broken; remove once B's getGreeting is stable.
  try { return (await import('./agent/index.js')).getGreeting(mode, params); }
  catch { return mode === 'tech' ? 'Hello, this is the plumbing dispatch line with a new emergency job.' : 'Emergency plumbing line, how can I help?'; }
}

const readBody = (req) => new Promise((resolve, reject) => {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 1e5) req.destroy(new Error('body too large')); });
  req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(body))));
  req.on('error', reject);
});

const xml = (res, body) => { res.writeHead(200, { 'Content-Type': 'text/xml' }); res.end(body); };
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'POST' && p.startsWith('/voice/')) {
    const params = await readBody(req);
    if (!config.mockTwilio && !validSignature(config.twilio.authToken, config.publicUrl + req.url, params, req.headers['x-twilio-signature'])) {
      res.writeHead(403); return res.end('invalid signature');
    }
    if (p === '/voice/inbound') {
      return xml(res, canCall(params.From).ok ? twiml.inbound(await greeting('customer', {})) : twiml.refused());
    }
    if (p === '/voice/tech') {
      const jobId = url.searchParams.get('jobId') || '';
      return xml(res, twiml.tech(await greeting('tech', { jobId }), jobId));
    }
    // Seconds are counted once, by the relay on socket close (see relay.js), not here.
    if (p === '/voice/handoff') return xml(res, twiml.handoff(params.HandoffData));
  }

  if (req.method === 'GET' && (p === '/' || p === '/events') && config.dashboardToken && !safeEqual(config.dashboardToken, url.searchParams.get('token'))) {
    return json(res, 401, { error: 'token required' });
  }
  if (req.method === 'GET' && p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': connected\n\n');
    const onEvent = (e) => res.write(`data: ${maskedJson(e)}\n\n`);
    const beat = setInterval(() => res.write(': ping\n\n'), 15000);
    bus.on('event', onEvent);
    req.on('close', () => { clearInterval(beat); bus.off('event', onEvent); });
    return;
  }
  if (req.method === 'GET' && p === '/health') return json(res, 200, { ok: true, mock: config.mock, budget: (({ day, calls, sms, minutes, perNumber }) => ({ day, calls, sms, minutes, numbers: Object.keys(perNumber).length }))(budgetSnapshot()) });
  if (req.method === 'GET' && p === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(await readFile(DASHBOARD));
  }
  json(res, 404, { error: 'not found' });
}

export function createServer() {
  const server = http.createServer((req, res) => route(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: 'internal' }); else res.end();
  }));
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/relay') return socket.destroy();
    // Twilio signs the WebSocket handshake over the wss URL it opened (no body params).
    const wssUrl = `wss://${new URL(config.publicUrl).host}${req.url}`;
    if (!config.mockTwilio && !validSignature(config.twilio.authToken, wssUrl, {}, req.headers['x-twilio-signature'])) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const mode = url.searchParams.get('mode') === 'tech' ? 'tech' : 'customer';
    wss.handleUpgrade(req, socket, head, (ws) => handleRelay(ws, { mode }));
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!config.mockTwilio && !config.twilio.authToken) console.error('ERROR: TWILIO_ACCOUNT_SID is set but TWILIO_AUTH_TOKEN is missing; every Twilio request will get 403.');
  createServer().listen(config.port, () => console.log(`listening on :${config.port} (mock=${config.mock}, mockTwilio=${config.mockTwilio})`));
}

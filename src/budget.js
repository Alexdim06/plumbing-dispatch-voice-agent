// Budget guard shared by voice (A) and tools (C). In-memory.
// shortcut: counters reset on restart (Render free); the hard cap is Twilio's own balance with auto-recharge OFF.
import { config } from './config.js';

const day = () => new Date().toISOString().slice(0, 10);
const state = { day: day(), calls: 0, sms: 0, perNumber: new Map(), seconds: 0 };
const roll = () => { if (state.day !== day()) Object.assign(state, { day: day(), calls: 0, sms: 0, perNumber: new Map() }); };

// Ask before accepting/placing a call. Returns { ok, reason }.
export function canCall(from) {
  roll();
  if (state.seconds / 60 >= config.maxTotalMinutes) return { ok: false, reason: 'budget' };
  if (state.calls >= config.maxCallsPerDay) return { ok: false, reason: 'daily' };
  if (from && (state.perNumber.get(from) || 0) >= config.maxCallsPerNumberPerDay) return { ok: false, reason: 'number' };
  state.calls++;
  if (from) state.perNumber.set(from, (state.perNumber.get(from) || 0) + 1);
  return { ok: true };
}
export const addCallSeconds = (s) => { state.seconds += Math.max(0, Number(s) || 0); };
export function canSms() { roll(); if (state.sms >= config.maxSmsPerDay) return false; state.sms++; return true; }
export const budgetSnapshot = () => ({ ...state, perNumber: Object.fromEntries(state.perNumber), minutes: state.seconds / 60 });
export const _resetBudget = () => Object.assign(state, { day: day(), calls: 0, sms: 0, perNumber: new Map(), seconds: 0 });

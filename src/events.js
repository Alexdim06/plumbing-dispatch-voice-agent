// In-process event bus. The dashboard (SSE) subscribes; every part publishes.
// Event shape: { type, callSid, at: ms, ...data }
// Types: call.start, call.end, caller.said, agent.said, agent.interrupted,
//        tool.call, tool.result, latency (ms to first token), sms.sent, dispatch.call, job.updated, error
import { EventEmitter } from 'node:events';
export const bus = new EventEmitter();
bus.setMaxListeners(100);
export const publish = (type, data = {}) => bus.emit('event', { type, at: Date.now(), ...data });

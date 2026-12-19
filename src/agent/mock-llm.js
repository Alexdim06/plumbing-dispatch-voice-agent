// Deterministic scripted LLM with the same stream shape as llm.js, so the whole tool loop runs without keys.
// Reacts to keywords in the last user message, or to the last tool result.

const tick = () => new Promise((r) => setImmediate(r));
let seq = 0;
const issue = (s) => (/burst|spray|pipe/i.test(s) ? 'burst_pipe' : 'leak');

function reply(messages) {
  const sys = messages[0]?.content || '';
  const ctx = (k) => sys.match(new RegExp(`${k}: (\\S+)`))?.[1];
  const last = messages.at(-1);
  const said = messages.filter((m) => m.role === 'user').map((m) => m.content).join(' \n');
  const call = (name, args, text) => ({ text, calls: [{ name, args }] });

  if (last.role === 'tool') {
    const r = JSON.parse(last.content);
    const name = messages.findLast((m) => m.tool_calls)?.tool_calls.find((c) => c.id === last.tool_call_id)?.function.name;
    if (r.error) return { text: "Sorry, I hit a snag on my end. I can connect you to a person if you'd like." };
    switch (name) {
      case 'check_service_area':
        if (!r.in_area) return { text: "I'm sorry, that ZIP is outside our service area. I can connect you to a person to help." };
        return call('get_price_estimate', { issue_type: issue(said), urgency: 'emergency' });
      case 'get_price_estimate':
        return { text: `Good news, we cover your area. The emergency visit fee is ${r.visit_fee} dollars, and most repairs like this run ${r.range_low} to ${r.range_high}. What's the street address?` };
      case 'create_job': return call('dispatch_technician', { job_id: r.job_id });
      case 'dispatch_technician':
        return call('send_sms', { to: ctx('Caller phone'), body: `Your plumber request is booked. ${r.tech_name || 'A technician'} is being called now. We'll text the arrival time.` });
      case 'send_sms': return { text: "You're all set. I'm calling our on-call plumber now, and I just texted you a confirmation. Keep the water off until they arrive." };
      case 'accept_job': return { text: 'Thanks, the customer will get a text with your arrival time. Drive safe.' };
      case 'decline_job': return { text: "No problem, I'll call the next tech. Thanks." };
      default: return { text: 'Okay.' };
    }
  }

  const t = String(last.content).toLowerCase();
  if (/\bgas\b|spark|electric|smoke|burning/.test(t)) {
    return { text: "Please leave the house right now and call nine one one from outside. Don't touch any switches. Stay safe." };
  }
  if (/transfer|human|real person|\bperson\b|manager/.test(t)) return call('transfer_to_human', { reason: 'caller asked for a person' });

  if (/how long|when will|eta/.test(t)) return { text: "Your plumber will text you an arrival time as soon as they're on the way." };
  if (!t.includes('?') && /\b(bye|goodbye|thanks|thank you|that's all)\b/.test(t)) return { text: "You're welcome. Help is on the way. Goodbye." };
  if (ctx('Mode') === 'tech') {
    const job_id = ctx('Job ID');
    if (/\b(no|can't|cannot|decline|busy)\b/.test(t)) return call('decline_job', { job_id, reason: 'tech unavailable' });
    if (/\b(yes|yeah|accept|take it|on my way|sure)\b/.test(t)) return call('accept_job', { job_id, eta_minutes: Number(t.match(/\d+/)?.[0]) || 40 });
    return { text: 'Can you take this job? Just say yes with your arrival time, or no.' };
  }

  if (/\bwait\b|hold on|one sec/.test(t)) return { text: "Take your time, I'm right here." };
  if (/\b(which|where)\b|can't find|don't know/.test(t)) {
    return { text: "It's usually where the main pipe enters the house, in the basement, garage, or near the water heater. Tell me when you see it." };
  }
  if (/\b(off|stopped|closed|turned it)\b/.test(t)) return { text: "Great job, the water's off. What's the ZIP code there?" };
  const zip = t.match(/\b\d{5}\b/)?.[0];
  if (zip && !/^\s*\d+\s+[a-z]/.test(t)) return call('check_service_area', { zip }, 'Let me check that. ');
  if (/^\s*\d+\s+[a-z]/.test(t)) {
    return call('create_job', {
      customer_name: said.match(/my name is (\w+(?: \w+)?)/i)?.[1] || 'Caller', phone: ctx('Caller phone'),
      address: last.content.trim(), zip: said.match(/\b\d{5}\b/)?.[0], issue_type: issue(said), urgency: 'emergency',
      water_shut_off: /\b(off|stopped|closed)\b/i.test(said), notes: 'Booked by phone agent',
    }, 'One moment, booking that now. ');
  }
  if (/water|leak|burst|pipe|flood|spray/.test(t)) {
    return { text: "Okay, let's stop the water first. Do you know where your main shutoff valve is?" };
  }
  return { text: "I'm here to help. Is water leaking right now?" };
}

export async function* mockStreamChat({ messages, signal }) {
  const { text = '', calls = [] } = reply(messages);
  for (const word of text.match(/\S+\s*/g) || []) {
    await tick();
    if (signal?.aborted) return;
    yield { type: 'text', delta: word, provider: 'mock' };
  }
  await tick();
  if (signal?.aborted) return;
  yield { type: 'tool_calls', provider: 'mock',
    calls: calls.map((c) => ({ id: `mock_${++seq}`, name: c.name, arguments: JSON.stringify(c.args) })) };
}

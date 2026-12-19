// Text REPL to talk to the agent. Mock: `npm run simulate`. Real LLM: `node --env-file=.env scripts/simulate.js`.
// Tech mode: `npm run simulate -- tech` (creates a demo job first so the briefing has details).
import readline from 'node:readline';
import { config } from '../src/config.js';
import { bus } from '../src/events.js';
import { runTool } from '../src/tools/index.js';
import { createSession } from '../src/agent/index.js';

const mode = process.argv[2] === 'tech' ? 'tech' : 'customer';
const from = '+15125550100';
const params = {};
if (mode === 'tech') {
  params.jobId = (await runTool('create_job', { customer_name: 'John Smith', phone: from, address: '123 Main Street',
    zip: '78701', issue_type: 'burst_pipe', urgency: 'emergency', water_shut_off: true }, { from })).job_id;
}
const dim = (s) => `\x1b[2m${s}\x1b[0m`;
bus.on('event', (e) => {
  if (['tool.call', 'tool.result', 'llm.fallback', 'latency', 'error', 'sms.sent', 'dispatch.call'].includes(e.type)) {
    const { type, at, callSid, ...rest } = e;
    console.log(dim(`  [${type}] ${JSON.stringify(rest)}`));
  }
});

const session = createSession({ callSid: 'SIM', from, mode, params });
console.log(`${config.mock ? 'MOCK' : config.llm.providers.map((p) => p.name).join(' → ')} | mode ${mode} | Ctrl+D to quit`);
console.log(`agent> ${session.greeting}`);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'you> ' });
rl.prompt();
for await (const line of rl) {
  if (!process.stdin.isTTY) console.log(line); // echo piped input
  if (line.trim()) {
    process.stdout.write('agent> ');
    let ended = false;
    await session.onPrompt(line, (m) => {
      if (m.type === 'text') process.stdout.write(m.token + (m.last ? '\n' : ''));
      if (m.type === 'end') { ended = true; console.log(`\n[end] ${m.handoffData}`); }
    });
    if (ended) break;
  }
  if (!rl.closed) rl.prompt();
}
rl.close();

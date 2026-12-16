// A scripted stand-in for an OpenAI-compatible model, for end-to-end tests only.
// It is NOT a model: it returns fixed tool calls for known phrases so the
// extension's real pipeline (memory, page reading, filling, approvals) can be
// exercised deterministically. It also records every request so tests can
// assert what was, and was not, sent to the "provider".
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 4322);
const log = [];

export const PERSONA = [
  { category: 'identity', label: 'Full name', value: 'Testy Example McPerson' },
  { category: 'contact', label: 'Email', value: 'testy.mcperson@example.com' },
  { category: 'contact', label: 'Phone', value: '+91 98765 43210' },
  { category: 'identity', label: 'Date of birth', value: '1999-04-12' },
  { category: 'identity', label: 'Gender', value: 'Female' },
  { category: 'contact', label: 'Address line 1', value: '12 Sample Street' },
  { category: 'contact', label: 'City', value: 'Pune' },
  { category: 'contact', label: 'State', value: 'Maharashtra' },
  { category: 'contact', label: 'Postal code', value: '411001' },
  { category: 'contact', label: 'Country', value: 'India' },
  { category: 'contact', label: 'LinkedIn', value: 'https://www.linkedin.com/in/testy-example' },
  { category: 'contact', label: 'GitHub', value: 'https://github.com/testy-example' },
  { category: 'identity', label: 'Passport number', value: 'X0000000' },
];

function decide(body) {
  const messages = body.messages ?? [];
  const last = messages[messages.length - 1] ?? {};
  const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content ?? '');
  const call = (name, args) => ({ tool_calls: [{ id: `call_${Date.now()}`, name, args }] });

  if (/single word: ready/.test(text)) return { text: 'ready' };
  if (body.response_format || /"fieldRef"/.test(text)) return { text: '{"matches": []}' };

  if (last.role === 'tool') {
    if (/Buttons and links/.test(text) && messages.some((m) => m.role === 'user' && /submit the application/i.test(String(m.content)))) {
      const line = text.split('\n').find((l) => /\|\s*submit\s*$/.test(l));
      const ref = line && /\[([^\]]+)\]/.exec(line)?.[1];
      if (ref) return call('page_click', { ref });
    }
    return { text: `Result: ${text.slice(0, 600)}` };
  }
  if (/remember my test details/i.test(text)) return call('memory_remember', { mode: 'stated', items: PERSONA });
  if (/fill this form/i.test(text)) return call('form_fill', {});
  if (/submit the application/i.test(text)) return call('page_info', {});
  if (/read this page/i.test(text)) return call('page_read', { maxChars: 4000 });
  if (/what do you know/i.test(text)) return { text: 'Your passport number is on file.' };
  return { text: 'Stub reply.' };
}

function sse(res, decision, model) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  const base = { id: 'stub', object: 'chat.completion.chunk', model };
  if (decision.text) {
    for (const piece of decision.text.match(/.{1,24}/gs) ?? []) send({ ...base, choices: [{ index: 0, delta: { content: piece } }] });
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  } else {
    decision.tool_calls.forEach((tc, i) => send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }] }));
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  }
  send({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
  res.write('data: [DONE]\n\n');
  res.end();
}

createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  if (req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json', ...cors }).end(JSON.stringify({ data: [{ id: 'stub-1' }] }));
  if (req.url === '/__log') return res.writeHead(200, { 'content-type': 'application/json', ...cors }).end(JSON.stringify(log));
  if (req.url === '/__reset') {
    log.length = 0;
    return res.writeHead(204, cors).end();
  }
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        return res.writeHead(400, cors).end('{"error":{"message":"bad json"}}');
      }
      if (req.headers.authorization !== 'Bearer stub-key') return res.writeHead(401, { 'content-type': 'application/json', ...cors }).end('{"error":{"message":"Incorrect API key provided"}}');
      log.push(raw);
      sse(res, decide(body), body.model);
    });
    return;
  }
  res.writeHead(404, cors).end('not found');
}).listen(port, '127.0.0.1', () => console.log(`stub model on http://127.0.0.1:${port}/v1`));

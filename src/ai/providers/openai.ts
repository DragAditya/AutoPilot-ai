import { readCapped, safeFetch } from '@/core/net';
import { sseData } from '../sse';
import {
  type ChatEvent,
  type ChatMessage,
  type ChatRequest,
  type ModelInfo,
  type Part,
  type ProviderAdapter,
  type ProviderConfig,
  ProviderError,
  type StopReason,
  explainHttpError,
} from '../types';

/**
 * Any endpoint that speaks the OpenAI chat-completions protocol: OpenAI,
 * DeepSeek, Groq, Perplexity, OpenRouter, Mistral, local servers such as
 * Ollama and LM Studio, and custom gateways.
 */

type OaiMessage =
  | { role: 'system' | 'user'; content: string | unknown[] }
  | { role: 'assistant'; content: string | null; tool_calls?: unknown[] }
  | { role: 'tool'; tool_call_id: string; content: string };

function toMessages(req: ChatRequest): OaiMessage[] {
  const out: OaiMessage[] = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const text = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
      const calls = m.parts.filter((p) => p.type === 'tool_call');
      out.push({
        role: 'assistant',
        content: text || null,
        ...(calls.length
          ? {
              tool_calls: calls.map((c) => {
                const call = c as Extract<Part, { type: 'tool_call' }>;
                return { id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } };
              }),
            }
          : {}),
      });
      continue;
    }
    const results = m.parts.filter((p) => p.type === 'tool_result') as Extract<Part, { type: 'tool_result' }>[];
    for (const r of results) out.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `Error: ${r.content}` : r.content });
    const rest = m.parts.filter((p) => p.type === 'text' || p.type === 'image');
    if (!rest.length) continue;
    if (rest.every((p) => p.type === 'text')) {
      out.push({ role: 'user', content: rest.map((p) => (p as { text: string }).text).join('\n') });
    } else {
      out.push({
        role: 'user',
        content: rest.map((p) =>
          p.type === 'text'
            ? { type: 'text', text: p.text }
            : { type: 'image_url', image_url: { url: `data:${(p as { mime: string }).mime};base64,${(p as { data: string }).data}` } },
        ),
      });
    }
  }
  return out;
}

export class OpenAICompatAdapter implements ProviderAdapter {
  constructor(
    private cfg: ProviderConfig,
    private apiKey: string,
  ) {}

  private get base() {
    return this.cfg.baseUrl.replace(/\/+$/, '');
  }

  private headers() {
    return {
      'content-type': 'application/json',
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...this.cfg.headers,
    };
  }

  async *chat(req: ChatRequest): AsyncGenerator<ChatEvent> {
    const stream = this.cfg.streaming;
    const body: Record<string, unknown> = { model: req.model, messages: toMessages(req), stream };
    if (stream) body.stream_options = { include_usage: true };
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    } else if (req.json) {
      body.response_format = { type: 'json_object' };
    }
    const send = (b: Record<string, unknown>) =>
      safeFetch(
        `${this.base}/chat/completions`,
        { method: 'POST', headers: this.headers(), body: JSON.stringify(b) },
        { purpose: 'provider', credentialed: true, timeoutMs: 180_000, signal: req.signal },
      );
    let res = await send(body);
    if (res.status === 400 && (body.stream_options || body.response_format)) {
      // Some compatible servers reject the optional extras. Retry once without them.
      const { stream_options: _s, response_format: _r, ...plain } = body;
      res = await send(plain);
    }
    if (!res.ok) throw explainHttpError(this.cfg.name, res.status, await readCapped(res, 64_000));

    let text = '';
    let usage = { input: 0, output: 0 };
    let finish = '';
    const calls = new Map<number, { id: string; name: string; args: string }>();

    const readUsage = (u?: { prompt_tokens?: number; completion_tokens?: number }) => {
      if (u) usage = { input: u.prompt_tokens ?? 0, output: u.completion_tokens ?? 0 };
    };

    if (stream && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for await (const data of sseData(res)) {
        if (data === '[DONE]') break;
        let chunk: {
          choices?: { delta?: { content?: string; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          error?: { message?: string };
        };
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk.error) throw new ProviderError('unavailable', `${this.cfg.name} reported an error: ${String(chunk.error.message ?? '').slice(0, 200)}`);
        readUsage(chunk.usage);
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (choice?.delta?.content) {
          text += choice.delta.content;
          yield { type: 'text', text: choice.delta.content };
        }
        for (const tc of choice?.delta?.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(idx, cur);
        }
      }
    } else {
      const j = JSON.parse(await readCapped(res)) as {
        choices?: { message?: { content?: string; tool_calls?: { id: string; function: { name: string; arguments: string } }[] }; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      readUsage(j.usage);
      const choice = j.choices?.[0];
      finish = choice?.finish_reason ?? '';
      text = choice?.message?.content ?? '';
      if (text) yield { type: 'text', text };
      (choice?.message?.tool_calls ?? []).forEach((tc, i) => calls.set(i, { id: tc.id, name: tc.function.name, args: tc.function.arguments }));
    }

    if (finish === 'content_filter') throw new ProviderError('refusal', `${this.cfg.name} declined to answer this request.`);
    const parts: Part[] = [];
    if (text) parts.push({ type: 'text', text });
    let n = 0;
    for (const c of calls.values()) {
      let args: Record<string, unknown> = {};
      try {
        args = c.args ? (JSON.parse(c.args) as Record<string, unknown>) : {};
      } catch {
        throw new ProviderError('bad_request', `${this.cfg.name} sent a tool request that could not be read.`);
      }
      parts.push({ type: 'tool_call', id: c.id || `call_${n++}`, name: c.name, args });
    }
    const stop: StopReason = calls.size ? 'tool' : finish === 'length' ? 'length' : 'end';
    yield { type: 'done', message: { role: 'assistant', parts } satisfies ChatMessage, usage, stop };
  }

  async listModels(): Promise<ModelInfo[]> {
    const res = await safeFetch(`${this.base}/models`, { headers: this.headers() }, { purpose: 'provider', credentialed: true, timeoutMs: 30_000 });
    const text = await readCapped(res, 4_000_000);
    if (!res.ok) throw explainHttpError(this.cfg.name, res.status, text);
    const j = JSON.parse(text) as { data?: { id: string; context_length?: number; context_window?: number }[] } | { id: string }[];
    const list = Array.isArray(j) ? j : (j.data ?? []);
    return list
      .filter((m) => typeof m?.id === 'string')
      .map((m) => ({ id: m.id, contextWindow: (m as { context_length?: number }).context_length ?? (m as { context_window?: number }).context_window }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
}

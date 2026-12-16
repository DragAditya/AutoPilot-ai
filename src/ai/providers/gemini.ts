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

/** Google Gemini over its REST API (generativelanguage.googleapis.com). */

interface GPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
}

/** Gemini accepts a subset of JSON Schema; drop the keywords it rejects. */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default' || k === 'const') continue;
    out[k] = k === 'properties' && v && typeof v === 'object'
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, toGeminiSchema(pv)]))
      : toGeminiSchema(v);
  }
  return out;
}

function toContents(messages: ChatMessage[]) {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.native?.kind === 'gemini') {
      return { role: 'model', parts: m.native.content as GPart[] };
    }
    const parts: GPart[] = [];
    for (const p of m.parts) {
      if (p.type === 'text') parts.push({ text: p.text });
      else if (p.type === 'image') parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
      else if (p.type === 'tool_call') parts.push({ functionCall: { name: p.name, args: p.args } });
      else parts.push({ functionResponse: { name: p.name, response: p.isError ? { error: p.content } : { result: p.content } } });
    }
    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
  });
}

export class GeminiAdapter implements ProviderAdapter {
  constructor(
    private cfg: ProviderConfig,
    private apiKey: string,
  ) {}

  private get base() {
    return this.cfg.baseUrl.replace(/\/+$/, '');
  }

  private headers() {
    return { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey, ...this.cfg.headers };
  }

  async *chat(req: ChatRequest): AsyncGenerator<ChatEvent> {
    const model = req.model.replace(/^models\//, '');
    const body: Record<string, unknown> = {
      contents: toContents(req.messages),
      generationConfig: {
        maxOutputTokens: req.maxTokens ?? 8192,
        ...(req.json && !req.tools?.length ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (req.system) body.systemInstruction = { parts: [{ text: req.system }] };
    if (req.tools?.length) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: toGeminiSchema(t.parameters),
          })),
        },
      ];
    }
    const stream = this.cfg.streaming;
    const url = `${this.base}/models/${encodeURIComponent(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    const res = await safeFetch(
      url,
      { method: 'POST', headers: this.headers(), body: JSON.stringify(body) },
      { purpose: 'provider', credentialed: true, timeoutMs: 180_000, signal: req.signal },
    );
    if (!res.ok) throw explainHttpError(this.cfg.name, res.status, await readCapped(res, 64_000));

    const nativeParts: GPart[] = [];
    const parts: Part[] = [];
    let usage = { input: 0, output: 0 };
    let finish = '';
    let blocked = '';
    let n = 0;

    const absorb = (chunk: Record<string, unknown>): string => {
      let text = '';
      const c = chunk as {
        candidates?: { content?: { parts?: GPart[] }; finishReason?: string }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
        promptFeedback?: { blockReason?: string };
      };
      if (c.promptFeedback?.blockReason) blocked = c.promptFeedback.blockReason;
      if (c.usageMetadata) {
        usage = {
          input: c.usageMetadata.promptTokenCount ?? usage.input,
          output: (c.usageMetadata.candidatesTokenCount ?? 0) + (c.usageMetadata.thoughtsTokenCount ?? 0) || usage.output,
        };
      }
      const cand = c.candidates?.[0];
      if (cand?.finishReason) finish = cand.finishReason;
      for (const p of cand?.content?.parts ?? []) {
        nativeParts.push(p);
        if (p.functionCall) {
          parts.push({ type: 'tool_call', id: p.functionCall.id ?? `call_${n++}`, name: p.functionCall.name, args: p.functionCall.args ?? {} });
        } else if (typeof p.text === 'string' && !p.thought) {
          text += p.text;
          const last = parts[parts.length - 1];
          if (last?.type === 'text') last.text += p.text;
          else parts.push({ type: 'text', text: p.text });
        }
      }
      return text;
    };

    if (stream) {
      for await (const data of sseData(res)) {
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        const text = absorb(chunk);
        if (text) yield { type: 'text', text };
      }
    } else {
      const text = absorb(JSON.parse(await readCapped(res)));
      if (text) yield { type: 'text', text };
    }

    if (blocked || finish === 'SAFETY' || finish === 'PROHIBITED_CONTENT' || finish === 'BLOCKLIST') {
      throw new ProviderError('refusal', `${this.cfg.name} declined to answer this request.`);
    }
    const hasCalls = parts.some((p) => p.type === 'tool_call');
    const stop: StopReason = hasCalls ? 'tool' : finish === 'MAX_TOKENS' ? 'length' : 'end';
    yield { type: 'done', message: { role: 'assistant', parts, native: { kind: 'gemini', content: nativeParts } }, usage, stop };
  }

  async listModels(): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    let pageToken = '';
    for (let page = 0; page < 5; page++) {
      const res = await safeFetch(
        `${this.base}/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
        { headers: this.headers() },
        { purpose: 'provider', credentialed: true, timeoutMs: 30_000 },
      );
      const text = await readCapped(res, 2_000_000);
      if (!res.ok) throw explainHttpError(this.cfg.name, res.status, text);
      const j = JSON.parse(text) as {
        models?: { name: string; displayName?: string; inputTokenLimit?: number; supportedGenerationMethods?: string[] }[];
        nextPageToken?: string;
      };
      for (const m of j.models ?? []) {
        if (!m.supportedGenerationMethods?.includes('generateContent')) continue;
        out.push({ id: m.name.replace(/^models\//, ''), label: m.displayName, contextWindow: m.inputTokenLimit, vision: true });
      }
      if (!j.nextPageToken) break;
      pageToken = j.nextPageToken;
    }
    return out;
  }
}

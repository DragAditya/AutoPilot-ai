import Anthropic from '@anthropic-ai/sdk';
import { safeFetch } from '@/core/net';
import {
  type ChatEvent,
  type ChatRequest,
  type ModelInfo,
  type Part,
  type ProviderAdapter,
  type ProviderConfig,
  ProviderError,
  type StopReason,
} from '../types';

/**
 * Anthropic's Messages API through the official SDK.
 *
 * The SDK's transport is swapped for `safeFetch`, so Claude calls obey the
 * same egress rules as every other request. The key is the user's own and
 * lives in the encrypted vault; `dangerouslyAllowBrowser` is set because an
 * extension service worker is a browser context, not because the key is
 * shipped to a public page.
 */

/** Used when the user has not picked a model for this provider. */
export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';

function toMessages(req: ChatRequest): Anthropic.MessageParam[] {
  return req.messages.map((m): Anthropic.MessageParam => {
    if (m.role === 'assistant' && m.native?.kind === 'anthropic') {
      // Thinking blocks must go back exactly as they arrived.
      return { role: 'assistant', content: m.native.content as Anthropic.ContentBlockParam[] };
    }
    const content: Anthropic.ContentBlockParam[] = [];
    for (const p of m.parts) {
      if (p.type === 'text') content.push({ type: 'text', text: p.text });
      else if (p.type === 'image') {
        content.push({ type: 'image', source: { type: 'base64', media_type: p.mime as 'image/png', data: p.data } });
      } else if (p.type === 'tool_call') content.push({ type: 'tool_use', id: p.id, name: p.name, input: p.args });
      else content.push({ type: 'tool_result', tool_use_id: p.id, content: p.content, is_error: !!p.isError });
    }
    // Tool results must lead the turn they belong to.
    content.sort((a, b) => Number(b.type === 'tool_result') - Number(a.type === 'tool_result'));
    return { role: m.role, content };
  });
}

function explain(name: string, e: unknown): Error {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError('auth', `${name} did not accept the API key.`, e.status);
  }
  if (e instanceof Anthropic.NotFoundError) return new ProviderError('not_found', `${name} could not find that model.`, e.status);
  if (e instanceof Anthropic.RateLimitError) return new ProviderError('rate_limit', `${name} says you have hit a rate limit.`, e.status);
  if (e instanceof Anthropic.BadRequestError) {
    return new ProviderError('bad_request', `${name} rejected the request (${e.message.slice(0, 200)}).`, e.status);
  }
  if (e instanceof Anthropic.APIConnectionError) return new ProviderError('network', `Could not reach ${name}.`);
  if (e instanceof Anthropic.APIError) {
    return new ProviderError('unavailable', `${name} is having trouble right now (error ${e.status ?? 'unknown'}).`, e.status);
  }
  return e instanceof Error ? e : new Error(String(e));
}

export class AnthropicAdapter implements ProviderAdapter {
  private client: Anthropic;

  constructor(
    private cfg: ProviderConfig,
    apiKey: string,
  ) {
    this.client = new Anthropic({
      apiKey,
      baseURL: cfg.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, ''),
      dangerouslyAllowBrowser: true,
      maxRetries: 1,
      defaultHeaders: cfg.headers,
      fetch: (url, init) =>
        safeFetch(String(url instanceof Request ? url.url : url), (init ?? {}) as RequestInit, {
          purpose: 'provider',
          credentialed: true,
          timeoutMs: 600_000,
          signal: (init as RequestInit | undefined)?.signal ?? undefined,
        }),
    });
  }

  async *chat(req: ChatRequest): AsyncGenerator<ChatEvent> {
    const system = req.json
      ? `${req.system ?? ''}\n\nReply with a single JSON value and nothing else.`.trim()
      : req.system;
    try {
      // Thinking, effort and sampling are left at the model's defaults:
      // current Claude models reason adaptively without being told to.
      const stream = this.client.messages.stream(
        {
          model: req.model || DEFAULT_CLAUDE_MODEL,
          max_tokens: req.maxTokens ?? 16000,
          ...(system ? { system } : {}),
          messages: toMessages(req),
          ...(req.tools?.length
            ? {
                tools: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.parameters as Anthropic.Tool.InputSchema,
                })),
              }
            : {}),
        },
        { signal: req.signal },
      );
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          yield { type: 'text', text: event.delta.text };
        }
      }
      const message = await stream.finalMessage();
      if (message.stop_reason === 'refusal') {
        throw new ProviderError('refusal', `${this.cfg.name} declined to answer this request.`);
      }
      const parts: Part[] = [];
      for (const block of message.content) {
        if (block.type === 'text') parts.push({ type: 'text', text: block.text });
        else if (block.type === 'tool_use') {
          parts.push({ type: 'tool_call', id: block.id, name: block.name, args: (block.input ?? {}) as Record<string, unknown> });
        }
      }
      const hasCalls = parts.some((p) => p.type === 'tool_call');
      if (message.stop_reason === 'max_tokens' && hasCalls) {
        throw new ProviderError('bad_request', `${this.cfg.name} ran out of room while writing a tool request.`);
      }
      const stop: StopReason = hasCalls ? 'tool' : message.stop_reason === 'max_tokens' ? 'length' : 'end';
      yield {
        type: 'done',
        message: { role: 'assistant', parts, native: { kind: 'anthropic', content: message.content } },
        usage: { input: message.usage.input_tokens, output: message.usage.output_tokens },
        stop,
      };
    } catch (e) {
      throw explain(this.cfg.name, e);
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const out: ModelInfo[] = [];
      for await (const m of this.client.models.list()) {
        out.push({ id: m.id, label: m.display_name, vision: true, contextWindow: (m as { max_input_tokens?: number }).max_input_tokens });
        if (out.length >= 200) break;
      }
      return out;
    } catch (e) {
      throw explain(this.cfg.name, e);
    }
  }
}

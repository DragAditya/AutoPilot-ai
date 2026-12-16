import type { Base } from '@/core/store';

/** Provider-neutral chat types. Adapters translate to and from these. */
export interface TextPart {
  type: 'text';
  text: string;
}
export interface ImagePart {
  type: 'image';
  mime: string;
  /** base64, no data: prefix */
  data: string;
}
export interface ToolCallPart {
  type: 'tool_call';
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface ToolResultPart {
  type: 'tool_result';
  id: string;
  name: string;
  content: string;
  isError?: boolean;
}
export type Part = TextPart | ImagePart | ToolCallPart | ToolResultPart;

export interface ChatMessage {
  role: 'user' | 'assistant';
  parts: Part[];
  /**
   * The provider's own representation of an assistant turn (thinking blocks,
   * thought signatures). Replayed untouched to the same provider kind so
   * reasoning state survives tool loops; ignored by every other provider.
   */
  native?: { kind: ProviderKind; content: unknown };
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema object */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  model: string;
  system?: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  /** Ask for a single JSON value as the reply. */
  json?: boolean;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface Usage {
  input: number;
  output: number;
}

export type StopReason = 'end' | 'tool' | 'length' | 'refusal';

export type ChatEvent =
  | { type: 'text'; text: string }
  | { type: 'done'; message: ChatMessage; usage: Usage; stop: StopReason };

export interface ModelInfo {
  id: string;
  label?: string;
  vision?: boolean;
  contextWindow?: number;
}

export type ProviderKind = 'gemini' | 'openai' | 'anthropic';

export interface ProviderConfig extends Base {
  name: string;
  /** Wire protocol. `openai` covers every OpenAI-compatible endpoint. */
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  /** Per task-kind model overrides for this provider, e.g. a cheaper model for classification. */
  models: ModelInfo[];
  enabled: boolean;
  streaming: boolean;
  capabilities: { vision: boolean; tools: boolean };
  /** Extra non-secret headers some gateways need. */
  headers: Record<string, string>;
  /** USD per million tokens, if the user wants cost estimates. */
  pricing?: { input: number; output: number };
  /** Set when this provider was created by learning an API from its docs. */
  integrationId?: string;
  lastTest?: { ok: boolean; at: number; message: string; latencyMs?: number };
}

export interface ProviderAdapter {
  chat(req: ChatRequest): AsyncGenerator<ChatEvent>;
  listModels(): Promise<ModelInfo[]>;
}

export type ProviderErrorKind = 'auth' | 'rate_limit' | 'unavailable' | 'bad_request' | 'refusal' | 'network' | 'not_found';

export class ProviderError extends Error {
  constructor(
    public kind: ProviderErrorKind,
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** Turn an HTTP failure into words a non-technical person can act on. */
export function explainHttpError(provider: string, status: number, body: string): ProviderError {
  const detail = extractErrorMessage(body);
  const tail = detail ? ` (${detail})` : '';
  if (status === 401 || status === 403) return new ProviderError('auth', `${provider} did not accept the API key${tail}.`, status);
  if (status === 404) return new ProviderError('not_found', `${provider} could not find that model or address${tail}.`, status);
  if (status === 429) return new ProviderError('rate_limit', `${provider} says you have hit a rate or quota limit${tail}.`, status);
  if (status === 400 || status === 422) return new ProviderError('bad_request', `${provider} rejected the request${tail}.`, status);
  if (status >= 500) return new ProviderError('unavailable', `${provider} is having trouble right now (error ${status}).`, status);
  return new ProviderError('bad_request', `${provider} returned an unexpected response (${status})${tail}.`, status);
}

function extractErrorMessage(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const m = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message ?? '');
    return String(m).slice(0, 240);
  } catch {
    return body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }
}

export function textOf(message: ChatMessage): string {
  return message.parts
    .filter((p): p is TextPart => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

export function toolCallsOf(message: ChatMessage): ToolCallPart[] {
  return message.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
}

export function userText(text: string): ChatMessage {
  return { role: 'user', parts: [{ type: 'text', text }] };
}

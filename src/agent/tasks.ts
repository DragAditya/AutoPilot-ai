import type { ChatMessage, ToolCallPart, ToolResultPart } from '@/ai/types';
import type { TaskKind } from '@/core/settings';
import { type Base, Store } from '@/core/store';

/**
 * Durable agent state. A task is written to the encrypted database after
 * every model reply and every tool result, so a suspended service worker or
 * a closed side panel never loses work: the task is picked up from the last
 * completed step.
 */
export type TaskStatus = 'running' | 'waiting_approval' | 'paused' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface StepLog {
  at: number;
  kind: 'model' | 'tool' | 'approval' | 'recovery' | 'note';
  title: string;
  detail?: string;
  ok?: boolean;
}

export interface PendingCalls {
  calls: ToolCallPart[];
  /** Index of the next call to run. Everything before it has a result. */
  index: number;
  results: ToolResultPart[];
  approvalId?: string;
  /** Set just before a side-effecting tool runs, cleared when its result is saved. */
  inFlight?: boolean;
}

export interface Task extends Base {
  title: string;
  status: TaskStatus;
  conversationId: string;
  kind: TaskKind;
  tabId?: number;
  /** Origin of the page the task started on. */
  origin?: string;
  /** True when a person started it (chat message, Fill button), false for automations. */
  userInitiated: boolean;
  messages: ChatMessage[];
  steps: StepLog[];
  pending?: PendingCalls;
  /** Model turns taken so far. */
  turns: number;
  providerId?: string;
  model?: string;
  servedBy?: string;
  error?: string;
  createdAt: number;
  finishedAt?: number;
  skillIds?: string[];
}

export interface ApprovalDetail {
  label: string;
  value: string;
}

export interface Approval extends Base {
  taskId: string;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  title: string;
  reason: string;
  severity: 'normal' | 'high';
  details: ApprovalDetail[];
  /**
   * An origin the approving click must also grant browser access to. The
   * permission prompt needs a user gesture, which only the UI has.
   */
  grantOrigin?: string;
  /** Ask for a secret in a password field. The value goes straight to the vault, never to a model. */
  secretFor?: { integrationId: string; label: string };
  createdAt: number;
  resolvedAt?: number;
}

export interface Conversation extends Base {
  title: string;
  createdAt: number;
}

export interface StoredMessage extends Base {
  conversationId: string;
  ts: number;
  role: 'user' | 'assistant' | 'note';
  text: string;
  taskId?: string;
  servedBy?: string;
}

export const tasks = new Store<Task>('tasks', ['status']);
export const approvals = new Store<Approval>('approvals', ['taskId', 'status']);
export const conversations = new Store<Conversation>('conversations');
export const messages = new Store<StoredMessage>('messages', ['conversationId', 'ts']);

export const ACTIVE_STATUSES: TaskStatus[] = ['running', 'waiting_approval', 'paused', 'interrupted'];

/** Live updates from the worker to open extension pages. Same-origin only. */
export type AgentEvent =
  | { type: 'delta'; taskId: string; conversationId: string; text: string }
  | { type: 'task'; taskId: string; conversationId: string; status: TaskStatus }
  | { type: 'approval'; approvalId: string; taskId: string }
  | { type: 'page'; tabId: number };

let channel: BroadcastChannel | undefined;
function events(): BroadcastChannel | undefined {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('autopilot-agent');
    (channel as unknown as { unref?: () => void }).unref?.();
  }
  return channel;
}

export function emitAgentEvent(ev: AgentEvent): void {
  events()?.postMessage(ev);
}

export function onAgentEvent(cb: (ev: AgentEvent) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  // A second channel object: a BroadcastChannel does not hear its own posts.
  const listener = new BroadcastChannel('autopilot-agent');
  listener.onmessage = (e: MessageEvent<AgentEvent>) => cb(e.data);
  return () => listener.close();
}

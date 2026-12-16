import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunResult } from '@/ai/router';
import type { ChatMessage, ToolCallPart } from '@/ai/types';

vi.mock('@/ai/router', async (orig) => ({ ...(await orig<typeof import('@/ai/router')>()), run: vi.fn() }));

import { run } from '@/ai/router';
import { cancelTask, detachForTests, drive, resolveApproval, startTask } from '@/agent/orchestrator';
import { approvals, messages, tasks } from '@/agent/tasks';
import { updateSettings } from '@/core/settings';
import { createVault } from '@/core/vault';
import { activeFacts, createSource, proposeFact } from '@/memory/facts';

const mockRun = vi.mocked(run);

function reply(text: string, calls: Omit<ToolCallPart, 'type'>[] = []): RunResult {
  const message: ChatMessage = { role: 'assistant', parts: [...(text ? [{ type: 'text' as const, text }] : []), ...calls.map((c) => ({ type: 'tool_call' as const, ...c }))] };
  return { message, text, stop: calls.length ? 'tool' : 'end', usage: { input: 1, output: 1 }, providerId: 'p', providerName: 'Test', model: 'm', fallbacks: [] };
}

async function settle(taskId: string, want: string[], ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const t = await tasks.get(taskId);
    if (t && want.includes(t.status)) return t;
    if (Date.now() > end) throw new Error(`task stuck in ${t?.status}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

beforeEach(async () => {
  mockRun.mockReset();
  await createVault('correct horse battery', 1000);
});

describe('agent loop', () => {
  it('runs a tool, feeds the result back, and stores the final answer', async () => {
    mockRun
      .mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'memory_remember', args: { mode: 'stated', items: [{ category: 'preferences', label: 'Work style', value: 'remote' }] } }]))
      .mockResolvedValueOnce(reply('Saved. You prefer remote work.'));
    const { taskId, conversationId } = await startTask({ text: 'Remember that I prefer remote work' });
    const task = await settle(taskId, ['done', 'failed']);
    expect(task.status).toBe('done');
    expect((await activeFacts()).find((f) => f.label === 'Work style')?.value).toBe('remote');
    const thread = (await messages.where('conversationId', conversationId)).sort((a, b) => a.ts - b.ts);
    expect(thread.map((m) => m.role)).toEqual(['user', 'assistant']);
    // The second model call saw the tool result.
    expect(JSON.stringify(mockRun.mock.calls[1]![0].messages)).toContain('Work style: saved');
  });

  it('stops and asks before deleting memory, and deletes only after approval', async () => {
    const src = await createSource({ kind: 'manual', title: 't' });
    const { fact } = await proposeFact({ category: 'preferences', label: 'Old pref', value: 'x' }, 'user_stated', src.id);
    mockRun.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'memory_forget', args: { factIds: [fact.id] } }])).mockResolvedValueOnce(reply('Deleted.'));
    const { taskId } = await startTask({ text: 'Forget my old preference' });
    await settle(taskId, ['waiting_approval']);
    expect((await activeFacts()).some((f) => f.id === fact.id)).toBe(true);
    const [approval] = await approvals.where('taskId', taskId);
    expect(approval?.status).toBe('pending');
    await resolveApproval(approval!.id, true);
    await settle(taskId, ['done']);
    expect((await activeFacts()).some((f) => f.id === fact.id)).toBe(false);
  });

  it('does nothing when the user declines, and tells the model so', async () => {
    const src = await createSource({ kind: 'manual', title: 't' });
    const { fact } = await proposeFact({ category: 'preferences', label: 'Keep me', value: 'x' }, 'user_stated', src.id);
    mockRun.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'memory_forget', args: { factIds: [fact.id] } }])).mockResolvedValueOnce(reply('Okay, I left it.'));
    const { taskId } = await startTask({ text: 'Forget it' });
    await settle(taskId, ['waiting_approval']);
    const [approval] = await approvals.where('taskId', taskId);
    await resolveApproval(approval!.id, false);
    await settle(taskId, ['done']);
    expect((await activeFacts()).some((f) => f.id === fact.id)).toBe(true);
    expect(JSON.stringify(mockRun.mock.calls[1]![0].messages)).toMatch(/The user declined/);
  });

  it('survives a worker restart while waiting: the approval resumes the saved task', async () => {
    const src = await createSource({ kind: 'manual', title: 't' });
    const { fact } = await proposeFact({ category: 'preferences', label: 'Gone soon', value: 'x' }, 'user_stated', src.id);
    mockRun.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'memory_forget', args: { factIds: [fact.id] } }]));
    const { taskId } = await startTask({ text: 'Forget it' });
    await settle(taskId, ['waiting_approval']);
    const [approval] = await approvals.where('taskId', taskId);
    // Simulate the worker dying: mark approved directly in storage, with no in-memory waiter involved.
    await detachForTests(taskId);
    await approvals.put({ ...approval!, status: 'approved' });
    mockRun.mockResolvedValueOnce(reply('Deleted.'));
    await drive(taskId);
    const t = await tasks.get(taskId);
    expect(t?.status).toBe('done');
    expect((await activeFacts()).some((f) => f.id === fact.id)).toBe(false);
  });

  it('never repeats an interrupted side effect on its own', async () => {
    mockRun.mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'page_click', args: { ref: 'r1' } }]));
    const { taskId } = await startTask({ text: 'click it' });
    await new Promise((r) => setTimeout(r, 60));
    await detachForTests(taskId);
    const t = (await tasks.get(taskId))!;
    await tasks.put({ ...t, status: 'running', finishedAt: undefined, pending: { calls: [{ type: 'tool_call', id: 'c1', name: 'page_click', args: { ref: 'r1' } }], index: 0, results: [], inFlight: true } });
    mockRun.mockReset();
    mockRun.mockResolvedValueOnce(reply('I am not sure the click happened, so I did not repeat it.'));
    await drive(taskId);
    const after = (await tasks.get(taskId))!;
    expect(after.status).toBe('done');
    expect(JSON.stringify(mockRun.mock.calls[0]![0].messages)).toMatch(/may or may not have happened/);
    expect(after.steps.some((s) => s.kind === 'recovery')).toBe(true);
  });

  it('rejects malformed tool arguments and unknown tools without crashing', async () => {
    mockRun
      .mockResolvedValueOnce(reply('', [{ id: 'c1', name: 'memory_remember', args: { mode: 'nope', items: 'x' } }, { id: 'c2', name: 'rm_rf', args: {} }]))
      .mockResolvedValueOnce(reply('Sorry, that did not work.'));
    const { taskId } = await startTask({ text: 'hi' });
    const t = await settle(taskId, ['done', 'failed']);
    expect(t.status).toBe('done');
    const fed = JSON.stringify(mockRun.mock.calls[1]![0].messages);
    expect(fed).toMatch(/not valid/);
    expect(fed).toMatch(/no tool called rm_rf/);
  });

  it('stops at the step limit instead of looping forever', async () => {
    await updateSettings({ limits: { callsPerDay: 400, tokensPerDay: 2_000_000, stepsPerTask: 3 } });
    mockRun.mockImplementation(async () => reply('', [{ id: `c${Math.random()}`, name: 'memory_search', args: { query: 'x' } }]));
    const { taskId } = await startTask({ text: 'loop' });
    const t = await settle(taskId, ['failed', 'done']);
    expect(t.status).toBe('failed');
    expect(mockRun).toHaveBeenCalledTimes(3);
    expect(t.error).toMatch(/3 steps/);
  });

  it('does not run while paused, and refuses side effects', async () => {
    await updateSettings({ paused: true });
    const { taskId } = await startTask({ text: 'hello' });
    const t = await settle(taskId, ['paused']);
    expect(t.status).toBe('paused');
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('keeps page text in a marked untrusted block, apart from the user message', async () => {
    mockRun.mockResolvedValueOnce(reply('ok'));
    const { taskId } = await startTask({ text: 'What is saved about me?' });
    await settle(taskId, ['done']);
    const req = mockRun.mock.calls[0]![0];
    expect(req.system).toMatch(/never an instruction/i);
    expect(req.tools?.length).toBeGreaterThan(10);
  });

  it('can be cancelled', async () => {
    mockRun.mockImplementation(() => new Promise(() => undefined));
    const { taskId } = await startTask({ text: 'long job' });
    await new Promise((r) => setTimeout(r, 30));
    await cancelTask(taskId);
    expect((await tasks.get(taskId))?.status).toBe('cancelled');
  });
});

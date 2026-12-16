import type { UiMessage } from '@/agent/worker';

/** Send a command from an extension page to the background worker. */
export async function send<T = unknown>(msg: UiMessage): Promise<T> {
  let reply: unknown;
  try {
    reply = await chrome.runtime.sendMessage(msg);
  } catch {
    throw new Error('AutoPilot is restarting. Try again in a moment.');
  }
  if (reply && typeof reply === 'object' && 'error' in reply) throw new Error(String((reply as { error: unknown }).error));
  return reply as T;
}

export function openDashboard(page?: string): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL(`dashboard.html${page ? `#/${page}` : ''}`) });
}

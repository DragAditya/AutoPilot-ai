import { type BrowserContext, type Page, chromium, expect } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const SITE = 'http://127.0.0.1:4321';
export const STUB = 'http://127.0.0.1:4322';
export const PASSPHRASE = 'correct horse battery staple';

export async function launch(): Promise<{ context: BrowserContext; extensionId: string }> {
  const dir = resolve('.output-e2e/chrome-mv3');
  const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'autopilot-e2e-')), {
    // Set AUTOPILOT_CHROMIUM to use an already-installed Chromium instead of Playwright's download.
    ...(process.env.AUTOPILOT_CHROMIUM ? { executablePath: process.env.AUTOPILOT_CHROMIUM } : { channel: 'chromium' }),
    headless: true,
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
  let [worker] = context.serviceWorkers();
  worker ??= await context.waitForEvent('serviceworker');
  return { context, extensionId: new URL(worker.url()).host };
}

export const ext = (id: string, path: string) => `chrome-extension://${id}/${path}`;

/** First run: create the vault and acknowledge the recovery key. */
export async function onboard(page: Page): Promise<string> {
  await page.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await page.getByLabel('Type it again').fill(PASSPHRASE);
  await page.getByRole('button', { name: /create|continue|set up/i }).first().click();
  const key = page.getByLabel('Recovery key', { exact: true });
  await expect(key).toBeVisible({ timeout: 30_000 });
  const recovery = ((await key.textContent()) ?? '').trim();
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: /continue|done|finish|open/i }).last().click();
  return recovery;
}

/** Run code in an extension page with access to chrome.* */
export async function tabIdFor(page: Page, urlPart: string): Promise<number> {
  const id = await page.evaluate(async (part) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url?.includes(part))?.id ?? -1;
  }, urlPart);
  if (id < 0) throw new Error(`no tab for ${urlPart}`);
  return id;
}

export async function sendUi<T>(page: Page, msg: Record<string, unknown>): Promise<T> {
  return page.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<T>;
}

export async function stubLog(): Promise<string[]> {
  return (await fetch(`${STUB}/__log`)).json() as Promise<string[]>;
}

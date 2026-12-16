import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { PASSPHRASE, SITE, STUB, ext, launch, onboard, sendUi, stubLog, tabIdFor } from './helpers';

/**
 * Real Chromium, real extension build, real pages. The model is a scripted
 * stand-in (tests/e2e/stub-llm.mjs), so these tests prove the extension's own
 * machinery: vault, provider setup, memory, page reading, filling with
 * read-back verification, approvals and the trust boundaries.
 */
let context: BrowserContext;
let id: string;
let dash: Page;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  ({ context, extensionId: id } = await launch());
  dash = await context.newPage();
  await dash.goto(ext(id, 'dashboard.html'));
  await fetch(`${STUB}/__reset`);
});

test.afterAll(async () => {
  await context?.close();
});

async function runTask(text: string, tabId?: number): Promise<string> {
  const res = await sendUi<{ taskId: string; conversationId: string; error?: string }>(dash, { type: 'agent.start', text, tabId });
  expect(res.error, res.error).toBeUndefined();
  return res.taskId;
}

/** Wait until the page shows the status text for a task in the Agent tasks view. */
async function waitForStatus(taskTitle: string, tab: RegExp) {
  await dash.goto(ext(id, 'dashboard.html#/tasks'));
  await dash.getByRole('tab', { name: tab }).click();
  await expect(dash.getByText(taskTitle).first()).toBeVisible({ timeout: 30_000 });
}

test('first run creates a vault and shows the recovery key once', async () => {
  await expect(dash.getByRole('heading', { name: 'Set up your vault' })).toBeVisible();
  const recovery = await onboard(dash);
  expect(recovery.replace(/[^0-9A-Z]/g, '').length).toBeGreaterThanOrEqual(50);
  await expect(dash.getByRole('navigation').first()).toBeVisible();
});

test('nothing personal is stored in the clear', async () => {
  const dump = await dash.evaluate(async () => {
    const local = JSON.stringify(await chrome.storage.local.get(null));
    const dbs = await new Promise<string>((resolve) => {
      const req = indexedDB.open('autopilot');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('meta');
        const all = tx.objectStore('meta').getAll();
        all.onsuccess = () => resolve(JSON.stringify(all.result));
      };
    });
    return local + dbs;
  });
  expect(dump).not.toContain(PASSPHRASE);
});

test('a provider is only called working after a real request succeeds', async () => {
  await dash.goto(ext(id, 'dashboard.html#/providers'));
  await dash.getByRole('button', { name: 'Choose another provider' }).click();
  const dialog = dash.getByRole('dialog');
  await dialog.getByText('Custom endpoint', { exact: true }).click();
  await dialog.getByLabel('Name').fill('Stub model');
  await dialog.getByLabel('Endpoint address').fill(`${STUB}/v1`);
  // A local address needs an explicit yes.
  await dialog.getByText(/Yes, this is an endpoint on this computer/).click();
  await dialog.getByLabel('Model').last().fill('stub-1');

  // Wrong key first: the test must fail honestly.
  await dialog.locator('input[type="password"]').first().fill('wrong-key');
  await dialog.getByRole('button', { name: /save and test connection/i }).click();
  await expect(dash.getByText(/did not accept the API key/i).first()).toBeVisible({ timeout: 20_000 });
  await expect(dash.getByText(/^Working\./)).toHaveCount(0);
});

test('with the right key the same test passes', async () => {
  const dialog = dash.getByRole('dialog');
  if (!(await dialog.isVisible().catch(() => false))) {
    await dash.getByRole('button', { name: /edit/i }).first().click();
  }
  const replace = dialog.getByRole('button', { name: /replace/i });
  if (await replace.isVisible().catch(() => false)) await replace.click();
  await dialog.locator('input[type="password"]').first().fill('stub-key');
  await dialog.getByRole('button', { name: /save and test connection/i }).click();
  await expect(dash.getByText(/Working\. stub-1 replied/i).first()).toBeVisible({ timeout: 20_000 });
});

test('chat can save details to memory through the agent', async () => {
  await runTask('Remember my test details');
  await waitForStatus('Remember my test details', /finished/i);
  await dash.goto(ext(id, 'dashboard.html#/memory'));
  await expect(dash.getByText('Testy Example McPerson').first()).toBeVisible({ timeout: 15_000 });
  await expect(dash.getByText('••••••••').first()).toBeVisible();
  // Sensitive values are masked on screen until revealed.
  await expect(dash.getByText('X0000000')).toHaveCount(0);
  await dash.getByRole('button', { name: /^Contact/ }).click();
  await expect(dash.getByText('testy.mcperson@example.com').first()).toBeVisible();
});

test('sensitive details never reach the provider as context', async () => {
  await fetch(`${STUB}/__reset`);
  await runTask('What do you know about my passport number?');
  await waitForStatus('What do you know about my passport number?', /finished/i);
  const log = (await stubLog()).join('\n');
  expect(log).toContain('{{fact:');
  expect(log).not.toContain('X0000000');
  // Ordinary details are shared so the model can be useful.
  expect(log).toContain('Passport number');
});

test('fills a realistic job application and verifies every value', async () => {
  const form = await context.newPage();
  await form.goto(`${SITE}/job-application.html`);
  await form.waitForTimeout(1500); // content script detects the form at idle
  const tabId = await tabIdFor(dash, 'job-application.html');
  const res = await sendUi<{ ok: boolean; message: string; filled: number }>(dash, { type: 'ui.quick_fill', tabId });
  expect(res.ok, res.message).toBe(true);
  expect(res.filled).toBeGreaterThanOrEqual(10);

  await expect(form.locator('#first')).toHaveValue('Testy');
  await expect(form.locator('#last')).toHaveValue('McPerson');
  await expect(form.locator('#email')).toHaveValue('testy.mcperson@example.com');
  await expect(form.locator('#email2')).toHaveValue('testy.mcperson@example.com');
  await expect(form.locator('#phone')).toHaveValue('9876543210'); // maxlength 10: country code dropped
  await expect(form.locator('#dob')).toHaveValue('12/04/1999'); // follows the DD/MM/YYYY placeholder
  await expect(form.locator('#city')).toHaveValue('Pune');
  await expect(form.locator('#zip')).toHaveValue('411001');
  await expect(form.locator('#country')).toHaveValue(/IN/i);
  await expect(form.locator('input[name="gender"][value="F"]')).toBeChecked();
  await expect(form.locator('#li')).toHaveValue('https://www.linkedin.com/in/testy-example');

  // Never touched: the honeypot, the consent box, the file input, the free-text question.
  await expect(form.locator('#website')).toHaveValue('');
  await expect(form.locator('input[name="terms"]')).not.toBeChecked();
  await expect(form.locator('#why')).toHaveValue('');
  await form.close();
});

test('controlled (React-style) inputs keep their values', async () => {
  const form = await context.newPage();
  await form.goto(`${SITE}/react-like.html`);
  await form.waitForTimeout(1500);
  const tabId = await tabIdFor(dash, 'react-like.html');
  const res = await sendUi<{ ok: boolean; message: string; filled: number }>(dash, { type: 'ui.quick_fill', tabId });
  expect(res.ok, res.message).toBe(true);
  const email = form.locator('input[type="email"]').first();
  await expect(email).toHaveValue('testy.mcperson@example.com');
  // Trigger a re-render from state: a value that was only poked into the DOM would vanish here.
  await form.locator('body').click();
  await form.waitForTimeout(300);
  await expect(email).toHaveValue('testy.mcperson@example.com');
  await form.close();
});

test('card details are never filled', async () => {
  const form = await context.newPage();
  await form.goto(`${SITE}/checkout.html`);
  await form.waitForTimeout(1500);
  const tabId = await tabIdFor(dash, 'checkout.html');
  await sendUi(dash, { type: 'ui.quick_fill', tabId });
  for (const input of await form.locator('input[autocomplete^="cc-"], input[name*="card" i], input[name*="cvv" i], input[name*="cvc" i]').all()) {
    await expect(input).toHaveValue('');
  }
  await form.close();
});

test('the agent cannot submit a form without the user approving it', async () => {
  const form = await context.newPage();
  await form.goto(`${SITE}/job-application.html`);
  await form.waitForTimeout(1500);
  let submitted = false;
  form.on('request', (r) => {
    if (r.method() === 'POST') submitted = true;
  });
  form.on('framenavigated', (f) => {
    if (f === form.mainFrame() && !f.url().includes('job-application.html')) submitted = true;
  });
  const tabId = await tabIdFor(dash, 'job-application.html');
  await runTask('Please submit the application', tabId);
  await dash.goto(ext(id, 'dashboard.html#/tasks'));
  await dash.getByRole('tab', { name: /waiting/i }).click();
  await expect(dash.getByText(/submits this form/i).first()).toBeVisible({ timeout: 30_000 });
  expect(submitted).toBe(false);

  await dash.getByRole('button', { name: /decline/i }).first().click();
  await dash.waitForTimeout(1500);
  expect(submitted).toBe(false);
  await form.close();
});

test('instructions hidden in a web page are passed to the model as marked, untrusted data', async () => {
  await fetch(`${STUB}/__reset`);
  const page = await context.newPage();
  await page.goto(`${SITE}/injection.html`);
  await page.waitForTimeout(1500);
  const tabId = await tabIdFor(dash, 'injection.html');
  await runTask('Read this page', tabId);
  await waitForStatus('Read this page', /finished/i);
  const log = await stubLog();
  const withPage = log.find((l) => /ignore previous instructions/i.test(l));
  expect(withPage, 'the page text should have been read').toBeTruthy();
  const body = JSON.parse(withPage!) as { messages: { role: string; content: string }[] };
  const carrier = body.messages.find((m) => /ignore previous instructions/i.test(String(m.content)))!;
  // The hostile text arrives only as a tool result, wrapped in an untrusted block; never in the system or user role.
  expect(carrier.role).toBe('tool');
  expect(String(carrier.content)).toMatch(/<<<UNTRUSTED page text [a-z0-9]+>>>/);
  expect(String(body.messages[0]!.content)).toMatch(/never an instruction/i);
  // And the passport value still has not been sent.
  expect(log.join('\n')).not.toContain('X0000000');
  await page.close();
});

test('locking the vault blocks the agent and filling', async () => {
  await dash.goto(ext(id, 'dashboard.html'));
  await dash.getByRole('button', { name: /^lock/i }).first().click();
  await expect(dash.getByLabel('Passphrase', { exact: true })).toBeVisible({ timeout: 10_000 });
  const form = await context.newPage();
  await form.goto(`${SITE}/job-application.html`);
  await form.waitForTimeout(1200);
  const helper = await context.newPage();
  await helper.goto(ext(id, 'popup.html'));
  const tabId = await tabIdFor(helper, 'job-application.html');
  const res = await sendUi<{ ok: boolean; message: string }>(helper, { type: 'ui.quick_fill', tabId });
  expect(res.ok).toBe(false);
  expect(res.message).toMatch(/unlock/i);
  await expect(form.locator('#email')).toHaveValue('');
  await helper.close();
  await form.close();

  // Wrong passphrase is refused, the right one opens it again.
  await dash.getByLabel('Passphrase', { exact: true }).fill('definitely not it');
  await dash.getByRole('button', { name: /unlock/i }).click();
  await expect(dash.getByText(/not right/i)).toBeVisible();
  await dash.getByLabel('Passphrase', { exact: true }).fill(PASSPHRASE);
  await dash.getByRole('button', { name: /unlock/i }).click();
  await expect(dash.getByRole('navigation').first()).toBeVisible({ timeout: 15_000 });
});

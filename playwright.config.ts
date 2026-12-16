import { defineConfig } from '@playwright/test';

// End-to-end tests load the built extension in real Chromium.
// Build first:  AUTOPILOT_E2E=1 npx wxt build
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  workers: 1,
  reporter: [['list']],
  use: { trace: 'off', actionTimeout: 10_000 },
  webServer: [
    { command: 'node tests/fixtures/serve.mjs 4321', url: 'http://127.0.0.1:4321/job-application.html', reuseExistingServer: true },
    { command: 'node tests/e2e/stub-llm.mjs 4322', url: 'http://127.0.0.1:4322/v1/models', reuseExistingServer: true },
  ],
});

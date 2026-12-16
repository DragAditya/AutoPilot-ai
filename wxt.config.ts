import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';

// One manifest for Chrome, Edge, Brave and other Chromium browsers (MV3).

// Test builds only (AUTOPILOT_E2E=1): pre-grant loopback so automated browser
// tests are not blocked by a permission dialog they cannot click. Release
// builds never include this.
const e2e = process.env.AUTOPILOT_E2E === '1';
const e2eHosts = e2e ? ['http://127.0.0.1/*'] : [];
export default defineConfig({
  srcDir: 'src',
  outDir: e2e ? '.output-e2e' : '.output',
  vite: () => ({
    plugins: [react(), tailwindcss()],
    build: { target: 'chrome116', sourcemap: false },
  }),
  manifest: {
    name: 'AutoPilot AI',
    short_name: 'AutoPilot',
    description:
      'A personal AI agent for your browser. It remembers what you tell it, fills forms from your own data, and asks before doing anything that matters.',
    minimum_chrome_version: '116',
    permissions: ['storage', 'unlimitedStorage', 'sidePanel', 'activeTab', 'alarms', 'offscreen', 'identity', 'notifications'],
    // The primary provider and Drive sync are known up front. Every other
    // origin (custom providers, learned APIs, documentation sites) is asked
    // for one origin at a time, when the user adds it.
    host_permissions: ['https://generativelanguage.googleapis.com/*', 'https://www.googleapis.com/*', 'https://oauth2.googleapis.com/*', ...e2eHosts],
    optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
    action: { default_title: 'AutoPilot AI' },
    content_security_policy: {
      extension_pages:
        "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    },
    icons: { 16: 'icon/16.png', 32: 'icon/32.png', 48: 'icon/48.png', 128: 'icon/128.png' },
  },
});

import { defineContentScript } from 'wxt/utils/define-content-script';
import { clickRef, highlight, scrollToRef } from '@/browser/actions';
import { hideChip, showChip } from '@/browser/chip';
import { fillFields, uploadFile } from '@/browser/fill';
import { countFillable, outlinePage, readPageText, screenMarks, snapshotForm } from '@/browser/perception';
import type { FromContent, ToContent } from '@/browser/protocol';

/**
 * Runs in every frame of every http(s) page, so the always-on path is kept
 * tiny: a quick selector count on idle, and a full snapshot only when a page
 * has a real form. Page content leaves this script only in direct reply to a
 * request from our own background worker (plus the form-detected notice).
 */

const MIN_FIELDS = 3;
const DEBOUNCE_MS = 700;
const MAX_READ_CHARS = 200_000;

function send(msg: FromContent): void {
  try {
    // The extension may be reloading or updating; a dead port is not an error worth surfacing.
    void chrome.runtime.sendMessage(msg).catch(() => undefined);
  } catch {
    // Extension context invalidated.
  }
}

async function readEnabled(): Promise<boolean> {
  try {
    const got = await chrome.storage.local.get('settings');
    const s = got.settings as { enabled?: unknown; blockedSites?: unknown } | undefined;
    if (s?.enabled === false) return false;
    const blocked = Array.isArray(s?.blockedSites) ? (s.blockedSites as unknown[]) : [];
    return !blocked.some((b) => typeof b === 'string' && (b === location.hostname || b === location.origin));
  } catch {
    return true; // missing settings mean enabled
  }
}

function base64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function handle(msg: ToContent): Promise<unknown> {
  switch (msg.type) {
    case 'ping':
      return { ok: true, frame: location.href };
    case 'snapshot':
      return snapshotForm(document, { includeHidden: msg.includeHidden === true });
    case 'fill':
      return fillFields(Array.isArray(msg.items) ? msg.items : []);
    case 'upload':
      return uploadFile(msg.ref, { name: msg.file.name, mime: msg.file.mime, bytes: base64ToBuffer(msg.file.base64) });
    case 'click':
      return clickRef(msg.ref);
    case 'scroll':
      return scrollToRef(msg.ref, msg.dy);
    case 'read_page':
      return readPageText(Math.max(0, Math.min(MAX_READ_CHARS, Number(msg.maxChars) || 0)));
    case 'outline':
      return outlinePage();
    case 'marks':
      return screenMarks();
    case 'highlight':
      return highlight(Array.isArray(msg.refs) ? msg.refs : []);
    case 'chip':
      // Only the top frame shows the chip; sub-frames would stack duplicates.
      if (window !== window.top) return { ok: false, reason: 'not_top_frame' };
      return { ok: showChip({ count: msg.count, text: msg.text, onFill: () => send({ type: 'chip_clicked' }) }) };
    case 'hide_chip':
      hideChip();
      return { ok: true };
    default:
      return { error: 'unknown_message' };
  }
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  allFrames: true,
  runAt: 'document_idle',
  async main() {
    let running = false;
    let lastKey = '';
    let lastCount = -1;
    let lastSignature = '';
    let lastUrl = location.href;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | null = null;

    const evaluate = () => {
      if (!running) return;
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        lastSignature = '';
        lastKey = '';
        send({ type: 'page_changed', url: lastUrl });
      }
      const { count, key } = countFillable(document);
      // Incremental: nothing about the visible field set changed, so skip the full snapshot.
      if (count === lastCount && key === lastKey) return;
      lastCount = count;
      lastKey = key;
      if (count < MIN_FIELDS) return;
      const snapshot = snapshotForm(document);
      if (snapshot.fields.length < MIN_FIELDS || snapshot.signature === lastSignature) return;
      lastSignature = snapshot.signature;
      send({ type: 'form_detected', snapshot });
    };

    const schedule = () => {
      if (!running) return;
      clearTimeout(timer);
      timer = setTimeout(evaluate, DEBOUNCE_MS);
    };

    const whenIdle = (fn: () => void) => {
      const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
      if (ric) ric(fn, { timeout: 2000 });
      else setTimeout(fn, 200);
    };

    // Wired on first enable only, so a disabled page carries no hooks at all.
    let wired = false;
    const wire = () => {
      if (wired) return;
      wired = true;
      // SPA navigation. Patching history here only sees calls made from this
      // isolated world, so the Navigation API and popstate cover the page's own
      // pushState calls; the URL check in evaluate() is the final backstop.
      for (const method of ['pushState', 'replaceState'] as const) {
        const original = history[method].bind(history);
        history[method] = ((...args: Parameters<History['pushState']>) => {
          original(...args);
          schedule();
        }) as History['pushState'];
      }
      window.addEventListener('popstate', schedule);
      (window as Window & { navigation?: EventTarget }).navigation?.addEventListener('navigatesuccess', schedule);

      chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
        // Only our own extension may drive the page.
        if (sender.id !== chrome.runtime.id || !running) return false;
        if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') return false;
        handle(msg as ToContent).then(sendResponse, (e: unknown) => sendResponse({ error: e instanceof Error ? e.message : String(e) }));
        return true;
      });
    };

    const start = () => {
      if (running) return;
      running = true;
      wire();
      observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        // Wizard steps are usually revealed by toggling these.
        attributeFilter: ['hidden', 'style', 'class', 'aria-hidden', 'disabled', 'open'],
      });
      whenIdle(evaluate);
    };

    const stop = () => {
      running = false;
      observer?.disconnect();
      observer = null;
      clearTimeout(timer);
      hideChip();
      lastCount = -1;
      lastKey = '';
      lastSignature = '';
    };

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !('settings' in changes)) return;
      void readEnabled().then((on) => (on ? start() : stop()));
    });

    if (await readEnabled()) start();
  },
});

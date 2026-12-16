import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ExternalLink, Globe, PanelRight, WandSparkles } from 'lucide-react';
import '@/assets/app.css';
import { providers } from '@/ai/registry';
import { errorMessage, hostOf, relativeTime } from '@/ui/format';
import { useSettings, useStoreList, useVaultStatus } from '@/ui/hooks';
import { Badge, Button, ICON, LiveText, Spinner, Toggle, cx } from '@/ui/kit';

interface ActiveTab {
  id?: number;
  windowId?: number;
  url?: string;
}

function openDashboard(hash = '') {
  const url = chrome.runtime.getURL(`dashboard.html${hash}`);
  try {
    void chrome.tabs.create({ url });
  } catch {
    window.open(url, '_blank');
  }
  window.close();
}

/** Turn whatever the background sends back into one sentence. */
function replyText(reply: unknown): string | null {
  if (typeof reply === 'string') return reply.trim() || null;
  if (reply && typeof reply === 'object') {
    const r = reply as Record<string, unknown>;
    for (const k of ['message', 'text', 'summary', 'error']) {
      const v = r[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  return null;
}

function Popup() {
  const status = useVaultStatus();
  return (
    <div className="w-[340px] bg-bg text-ink">
      <header className="flex h-11 items-center justify-between border-b border-line px-4">
        <span className="text-[13px] font-semibold">AutoPilot AI</span>
        {status && (
          <span className="flex items-center gap-1.5 text-xs text-ink-soft" aria-live="polite">
            <span aria-hidden="true" className={cx('size-1.5 rounded-full', status === 'unlocked' ? 'bg-ok' : 'bg-ink-faint')} />
            {status === 'unlocked' ? 'Unlocked' : status === 'locked' ? 'Locked' : 'Not set up'}
          </span>
        )}
      </header>
      {status === undefined ? (
        <div className="flex h-24 items-center justify-center text-ink-soft">
          <Spinner label="Loading" />
        </div>
      ) : status === 'uninitialised' ? (
        <Blocked line="AutoPilot is not set up yet. Setup takes about a minute." action="Set up AutoPilot" />
      ) : status === 'locked' ? (
        <Blocked line="Your vault is locked. Unlock it to use AutoPilot." action="Unlock in the dashboard" />
      ) : (
        <Unlocked />
      )}
    </div>
  );
}

function Blocked({ line, action }: { line: string; action: string }) {
  return (
    <div className="flex flex-col gap-3 p-4">
      <p className="text-[13px] leading-[1.55] text-ink-soft">{line}</p>
      <Button variant="primary" onClick={() => openDashboard()} className="w-full">
        {action}
      </Button>
    </div>
  );
}

function Unlocked() {
  const [settings, update] = useSettings();
  const { items, loading } = useStoreList(providers);
  const [tab, setTab] = useState<ActiveTab | null>(null);
  const [tabError, setTabError] = useState(false);
  const [filling, setFilling] = useState(false);
  const [fillResult, setFillResult] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
        setTab(t ? { id: t.id, windowId: t.windowId, url: t.url } : {});
      } catch {
        setTabError(true);
      }
    })();
  }, []);

  const def = items.find((p) => p.id === settings?.defaultProviderId);
  const host = tab?.url && /^https?:/.test(tab.url) ? hostOf(tab.url) : null;

  const openSidePanel = async () => {
    // Called straight from the click so the browser still counts it as a user action.
    try {
      if (chrome.sidePanel?.open && tab?.windowId !== undefined) {
        await chrome.sidePanel.open({ windowId: tab.windowId });
      } else {
        await chrome.windows.create({ url: chrome.runtime.getURL('sidepanel.html'), type: 'popup', width: 420, height: 720 });
      }
      window.close();
    } catch (e) {
      setFillResult(errorMessage(e, 'The side panel could not be opened.'));
    }
  };

  const fill = async () => {
    if (tab?.id === undefined) return;
    setFilling(true);
    setFillResult('');
    try {
      const reply: unknown = await chrome.runtime.sendMessage({ type: 'ui.quick_fill', tabId: tab.id });
      setFillResult(replyText(reply) ?? 'Nothing to fill on this page.');
    } catch {
      setFillResult('Nothing to fill on this page.');
    } finally {
      setFilling(false);
    }
  };

  if (!settings) {
    return (
      <div className="flex h-24 items-center justify-center text-ink-soft">
        <Spinner label="Loading" />
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-3 border-b border-line px-4 py-3">
        <Toggle size="sm" checked={settings.enabled} onChange={(v) => void update({ enabled: v })} label="Enabled" description={settings.enabled ? undefined : 'AutoPilot is not looking at any page.'} />
        <Toggle
          size="sm"
          checked={settings.paused}
          onChange={(v) => void update({ paused: v })}
          label="Pause agent"
          description={settings.paused ? 'Running tasks stop at their next step.' : undefined}
          disabled={!settings.enabled}
        />
      </div>

      <dl className="flex flex-col gap-2.5 border-b border-line px-4 py-3 text-[13px]">
        <div>
          <dt className="text-xs text-ink-soft">AI connection</dt>
          <dd className="mt-0.5">
            {loading ? (
              <Spinner label="Loading" />
            ) : def ? (
              <span className="flex flex-col gap-0.5">
                <span className="flex items-center gap-2">
                  <span className="truncate text-ink">{def.name}</span>
                  {def.lastTest ? <Badge tone={def.lastTest.ok ? 'ok' : 'danger'}>{def.lastTest.ok ? 'Working' : 'Failed'}</Badge> : <Badge>Not tested</Badge>}
                </span>
                {def.lastTest && (
                  <span className={cx('text-xs leading-5', def.lastTest.ok ? 'text-ink-soft' : 'text-danger')}>
                    {def.lastTest.ok ? `Tested ${relativeTime(def.lastTest.at)}` : def.lastTest.message}
                  </span>
                )}
              </span>
            ) : (
              <span className="flex items-center justify-between gap-2">
                <span className="text-ink-soft">No provider yet</span>
                <button type="button" onClick={() => openDashboard('#/providers')} className="text-xs text-accent underline-offset-4 hover:underline">
                  Add one in Providers
                </button>
              </span>
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-ink-soft">This page</dt>
          <dd className="mt-0.5 flex items-center gap-2 text-ink">
            <Globe {...ICON} aria-hidden="true" className="shrink-0 text-ink-soft" />
            <span className="truncate">{tabError ? 'Could not read the current tab' : tab === null ? 'Checking' : (host ?? 'Not a web page')}</span>
          </dd>
        </div>
      </dl>

      <div className="flex flex-col gap-2 px-4 py-3">
        <div className="grid grid-cols-2 gap-2">
          <Button icon={PanelRight} onClick={openSidePanel}>
            Open side panel
          </Button>
          <Button icon={WandSparkles} onClick={fill} loading={filling} disabled={!host || tab?.id === undefined || !settings.enabled}>
            Fill this page
          </Button>
        </div>
        <LiveText>{filling ? 'Looking for fields to fill' : fillResult}</LiveText>
      </div>

      <div className="border-t border-line px-4 py-2.5">
        <button type="button" onClick={() => openDashboard()} className="inline-flex items-center gap-1.5 text-[13px] text-ink-soft hover:text-ink">
          Open dashboard
          <ExternalLink {...ICON} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Popup />
  </StrictMode>,
);

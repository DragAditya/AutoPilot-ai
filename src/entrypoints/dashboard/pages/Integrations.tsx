import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, CircleAlert, Lock } from 'lucide-react';
import { type Integration, integrations } from '@/integrations/model';
import { setEnabled } from '@/integrations/registry';
import { errorMessage, hostOf, plural } from '@/ui/format';
import { useStoreList, useVaultStatus } from '@/ui/hooks';
import { Card, EmptyState, ICON, Notice, PageHeader, Section, Spinner, Toggle, useToast } from '@/ui/kit';
import { AddIntegration } from './integrations/AddIntegration';
import { IntegrationDetail } from './integrations/Detail';
import { StatusBadge, Time } from './integrations/shared';

export function IntegrationsPage() {
  const vault = useVaultStatus();
  const { items, loading, error } = useStoreList(integrations);
  const [openId, setOpenId] = useState<string | null>(null);

  const list = useMemo(() => [...items].sort((a, b) => a.spec.name.localeCompare(b.spec.name)), [items]);
  const open = openId ? list.find((i) => i.id === openId) : undefined;

  useEffect(() => {
    // The integration was deleted here or in another window.
    if (openId && !loading && !open) setOpenId(null);
  }, [openId, loading, open]);

  if (vault === 'locked') {
    return (
      <>
        <PageHeader title="Integrations" />
        <Notice tone="neutral" icon={Lock} title="Your vault is locked">
          <p>Integrations and their keys are stored encrypted. Unlock your vault to see and use them.</p>
        </Notice>
      </>
    );
  }

  if (open) return <IntegrationDetail key={open.id} it={open} onBack={() => setOpenId(null)} />;

  return (
    <>
      <PageHeader
        title="Integrations"
        description="Connect AutoPilot to other services through their APIs. Show it the documentation and it works out how the API is used; you check the result, add your key and test it with a real request."
      />

      <Section title="Add an integration">
        <AddIntegration onAdded={(it) => setOpenId(it.id)} />
      </Section>

      <Section title="Your integrations">
        {loading ? (
          <div className="py-6 text-ink-soft">
            <Spinner label="Loading integrations" />
          </div>
        ) : error ? (
          <Notice tone="danger" icon={CircleAlert} title="Your integrations could not be read">
            <p>{error}</p>
          </Notice>
        ) : list.length === 0 ? (
          <EmptyState
            title="No integrations yet"
            body="An integration lets AutoPilot use another service, such as an AI model, a calendar or a job board, by calling its API with your key. Paste a link to the service's API documentation above, and AutoPilot will read it and show you what it found before anything is saved."
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {list.map((it) => (
              <IntegrationRow key={it.id} it={it} onOpen={() => setOpenId(it.id)} />
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}

function IntegrationRow({ it, onOpen }: { it: Integration; onOpen: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      await setEnabled(it.id, next);
    } catch (e) {
      toast.show(errorMessage(e), 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <li>
      <Card className="flex items-center gap-4 py-3">
        <button type="button" onClick={onOpen} className="group flex min-w-0 flex-1 items-center gap-3 rounded-md text-left">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-ink group-hover:text-accent">{it.spec.name}</span>
              <StatusBadge status={it.status} />
            </div>
            <p className="mt-1 text-[13px] text-ink-soft">
              <span className="font-mono text-xs">{hostOf(it.spec.baseUrl)}</span> · {plural(it.spec.endpoints.length, 'endpoint')} ·{' '}
              {it.lastOkAt ? (
                <>
                  last worked <Time at={it.lastOkAt} />
                </>
              ) : (
                'no successful connection yet'
              )}
            </p>
          </div>
          <ChevronRight {...ICON} aria-hidden="true" className="shrink-0 text-ink-faint group-hover:text-ink" />
        </button>
        <Toggle checked={it.enabled} onChange={toggle} disabled={busy} ariaLabel={`Use ${it.spec.name}`} />
      </Card>
    </li>
  );
}

import { useEffect, useState } from 'react';
import { Download, RefreshCw, Trash2 } from 'lucide-react';
import { type Integration, slugify } from '@/integrations/model';
import { exportIntegration, registerAsProvider, removeIntegration, updateSpec } from '@/integrations/registry';
import { errorMessage } from '@/ui/format';
import { Button, Card, ConfirmDialog, LiveText, Section, type Tone, useToast } from '@/ui/kit';
import { LearnSource } from './LearnSource';
import { LearnReview } from './Review';
import { useLearn } from './useLearn';

export function SettingsTab({ it, onDeleted }: { it: Integration; onDeleted: () => void }) {
  return (
    <>
      <UpdateSection it={it} />
      <ExportSection it={it} />
      {it.spec.aiProvider && <ProviderSection it={it} />}
      <DeleteSection it={it} onDeleted={onDeleted} />
    </>
  );
}

function UpdateSection({ it }: { it: Integration }) {
  const toast = useToast();
  const learner = useLearn();
  const [round, setRound] = useState(0);
  const [baseConfirmed, setBaseConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const result = learner.result;

  useEffect(() => {
    setBaseConfirmed(false);
    setStatus('');
  }, [result]);

  const blocked = !!result?.needsBaseUrlConfirmation && !baseConfirmed;

  const apply = async () => {
    if (!result || blocked) return;
    setSaving(true);
    setStatus('');
    try {
      const next = await updateSpec(it.id, result.spec);
      toast.show(`Updated ${next.spec.name} to version ${next.version}. Run a test to check it still works.`, 'ok');
      learner.reset();
      setRound((r) => r + 1);
    } catch (e) {
      setStatus(errorMessage(e, 'The update could not be applied.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section
      title="Update from the documentation"
      description="Read the documentation again to pick up new or changed endpoints. You can review the result before anything changes."
    >
      <Card className="flex flex-col gap-5">
        <div hidden={!!result}>
          <LearnSource key={round} learner={learner} initial={it.docsUrl ?? ''} submitLabel="Read it again" />
        </div>
        {result && (
          <>
            <div>
              <h3 className="text-sm font-semibold text-ink">Check the update</h3>
              <p className="mt-1 text-[13px] leading-[1.55] text-ink-soft">Nothing has changed yet. Version {it.version} stays in place until you apply this.</p>
            </div>
            <LearnReview result={result} baseConfirmed={baseConfirmed} onBaseConfirmed={setBaseConfirmed} previous={it.spec} />
            <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
              <Button variant="primary" icon={RefreshCw} onClick={apply} loading={saving} disabled={blocked}>
                Apply update
              </Button>
              <Button variant="ghost" onClick={learner.reset} disabled={saving}>
                Discard
              </Button>
              {blocked && <span className="text-xs text-warn">Confirm the API address above to continue.</span>}
            </div>
            <LiveText tone="danger">{status}</LiveText>
          </>
        )}
      </Card>
    </Section>
  );
}

function ExportSection({ it }: { it: Integration }) {
  const [status, setStatus] = useState<{ tone: Tone; text: string }>({ tone: 'neutral', text: '' });
  const run = async () => {
    try {
      const spec = await exportIntegration(it.id);
      const blob = new Blob([JSON.stringify(spec, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slugify(spec.name, 'integration')}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus({ tone: 'ok', text: 'Exported.' });
    } catch (e) {
      setStatus({ tone: 'danger', text: errorMessage(e, 'The export did not work.') });
    }
  };
  return (
    <Section title="Export" description="Download the description of this API as a JSON file, for a backup or to share. It contains no keys, tokens or history.">
      <div className="flex flex-wrap items-center gap-3">
        <Button icon={Download} onClick={run}>
          Export as JSON
        </Button>
        <LiveText tone={status.tone}>{status.text}</LiveText>
      </div>
    </Section>
  );
}

function ProviderSection({ it }: { it: Integration }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const working = it.status === 'working';

  const run = async () => {
    setBusy(true);
    setStatus('');
    try {
      await registerAsProvider(it.id);
      toast.show(`${it.spec.name} is now available in Providers.`, 'ok');
    } catch (e) {
      setStatus(errorMessage(e, 'It could not be added as a provider.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section
      title="Use as an AI provider"
      description={`${it.spec.name} looks like an AI chat service. AutoPilot can use it for its own work, alongside the providers you set up in Providers.`}
    >
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={run} loading={busy} disabled={!working}>
            {it.providerId ? 'Update the provider' : 'Use as an AI provider'}
          </Button>
          {it.providerId && <span className="text-[13px] text-ink-soft">Already available in Providers.</span>}
        </div>
        {!working && <p className="text-xs leading-5 text-ink-soft">It must pass a connection test first. Open the Test tab and send a real test request.</p>}
        <LiveText tone="danger">{status}</LiveText>
      </div>
    </Section>
  );
}

function DeleteSection({ it, onDeleted }: { it: Integration; onDeleted: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  return (
    <Section title="Delete" description="Removes this integration, its saved key and its history from this device.">
      <Button variant="danger" icon={Trash2} onClick={() => setOpen(true)}>
        Delete integration
      </Button>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Delete ${it.spec.name}?`}
        body={
          <p>
            The integration, its saved key and its test history are deleted.{it.providerId ? ' It is also removed from Providers.' : ''} This cannot be undone.
          </p>
        }
        confirmLabel="Delete integration"
        tone="danger"
        onConfirm={async () => {
          const name = it.spec.name;
          await removeIntegration(it.id);
          toast.show(`Deleted ${name}.`);
          onDeleted();
        }}
      />
    </Section>
  );
}

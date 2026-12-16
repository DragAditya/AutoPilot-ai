import { type FormEvent, useState } from 'react';
import { Plus, ShieldCheck, X } from 'lucide-react';
import { db } from '@/core/db';
import type { Settings } from '@/core/settings';
import { errorMessage, normaliseHostname } from '@/ui/format';
import { type SettingsUpdate, useSettings } from '@/ui/hooks';
import { Button, Card, ConfirmDialog, Field, IconButton, Input, Notice, PageHeader, RadioGroup, Section, Spinner, Toggle, useToast } from '@/ui/kit';
import { SyncSection } from './SyncSection';

const DELETE_PHRASE = 'delete everything';

export function SettingsPage() {
  const [settings, update] = useSettings();
  const toast = useToast();

  if (!settings) {
    return (
      <>
        <PageHeader title="Settings" />
        <Spinner label="Loading settings" />
      </>
    );
  }

  const save = async (patch: Partial<Settings>, message?: string) => {
    try {
      await update(patch);
      if (message) toast.show(message, 'ok');
    } catch (e) {
      toast.show(errorMessage(e), 'danger');
    }
  };

  return (
    <>
      <PageHeader title="Settings" description="How much AutoPilot does on its own, and where it is allowed to act." />

      <Section title="General">
        <Card>
          <Toggle
            checked={settings.enabled}
            onChange={(v) => void save({ enabled: v }, v ? 'AutoPilot is on.' : 'AutoPilot is off. It will not look at any page.')}
            label="Enabled"
            description="When off, AutoPilot does not look at or change any page. Your vault and settings are kept."
          />
        </Card>
      </Section>

      <Section title="Automation level">
        <Card className="flex flex-col gap-4">
          <RadioGroup
            name="autonomy"
            legend="How much AutoPilot may do without asking"
            value={settings.autonomy}
            onChange={(v) => void save({ autonomy: v }, 'Automation level saved.')}
            options={[
              { value: 'ask', label: 'Ask', description: 'AutoPilot does nothing on a page until you ask it to.' },
              { value: 'assist', label: 'Assist', description: 'AutoPilot notices forms and offers to fill them, and waits for you to say yes.' },
              { value: 'auto', label: 'Auto', description: 'On sites you trust, AutoPilot fills ordinary fields by itself. Elsewhere it behaves like Assist.' },
            ]}
          />
          <Notice icon={ShieldCheck} tone="neutral">
            <p>At every level, submitting a form, paying, signing and uploading identity documents always ask you first.</p>
          </Notice>
        </Card>
      </Section>

      <Section title="Sites">
        <div className="grid gap-4 md:grid-cols-2">
          <SiteList
            title="Trusted sites"
            description="In Auto mode, AutoPilot may fill ordinary fields on these sites without asking."
            field="trustedSites"
            other="blockedSites"
            settings={settings}
            update={update}
          />
          <SiteList
            title="Blocked sites"
            description="AutoPilot never reads or touches these sites, at any level."
            field="blockedSites"
            other="trustedSites"
            settings={settings}
            update={update}
          />
        </div>
      </Section>

      <SyncSection />

      <DangerZone />
    </>
  );
}

function SiteList({
  title,
  description,
  field,
  other,
  settings,
  update,
}: {
  title: string;
  description: string;
  field: 'trustedSites' | 'blockedSites';
  other: 'trustedSites' | 'blockedSites';
  settings: Settings;
  update: SettingsUpdate;
}) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const list = settings[field];

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const host = normaliseHostname(draft);
    if (!host) return setError('That does not look like a website address. Try something like example.com.');
    if (list.includes(host)) return setError(`${host} is already in this list.`);
    if (settings[other].includes(host)) {
      return setError(`${host} is in the ${other === 'trustedSites' ? 'trusted' : 'blocked'} list. Remove it there first.`);
    }
    setError('');
    await update((s) => ({ [field]: [...s[field], host].sort() }));
    setDraft('');
  };

  return (
    <Card className="flex flex-col gap-3">
      <div>
        <h3 className="text-[13px] font-semibold text-ink">{title}</h3>
        <p className="mt-0.5 text-xs leading-5 text-ink-soft">{description}</p>
      </div>
      <form onSubmit={add} noValidate className="flex items-start gap-2">
        <Field label={`Add to ${title.toLowerCase()}`} hideLabel error={error} className="flex-1">
          <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="example.com" spellCheck={false} autoCapitalize="off" />
        </Field>
        <Button type="submit" icon={Plus} disabled={!draft.trim()}>
          Add
        </Button>
      </form>
      {list.length === 0 ? (
        <p className="text-xs text-ink-soft">No sites yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line rounded-md border border-line" aria-label={title}>
          {list.map((h) => (
            <li key={h} className="flex items-center justify-between gap-2 py-1 pr-1 pl-3">
              <span className="truncate font-mono text-xs text-ink">{h}</span>
              <IconButton size="sm" icon={X} label={`Remove ${h}`} onClick={() => void update((s) => ({ [field]: s[field].filter((x) => x !== h) }))} />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(new Error('The local database could not be deleted.'));
    // Another AutoPilot page still has it open. It closes on its own when asked; give it a moment.
    req.onblocked = () => setTimeout(() => reject(new Error('Another AutoPilot window is holding the database open. Close the side panel and other AutoPilot tabs, then try again.')), 8000);
  });
}

function DangerZone() {
  const [open, setOpen] = useState(false);
  return (
    <Section title="Danger zone">
      <Card className="flex flex-wrap items-center justify-between gap-4 border-danger/40">
        <div className="max-w-xl">
          <p className="text-[13px] font-medium text-ink">Delete everything on this device</p>
          <p className="mt-0.5 text-xs leading-5 text-ink-soft">
            Removes your vault, memory, documents, providers, keys, settings and activity history from this browser. This cannot be undone, and your
            recovery key will not bring anything back.
          </p>
        </div>
        <Button variant="danger" onClick={() => setOpen(true)}>
          Delete everything
        </Button>
      </Card>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Delete everything on this device?"
        body={<p>Everything AutoPilot has stored in this browser is erased and the page reloads to a fresh start. Copies you made elsewhere are not touched.</p>}
        requireText={DELETE_PHRASE}
        confirmLabel="Delete everything"
        tone="danger"
        onConfirm={async () => {
          db().close({ disableAutoOpen: false });
          await deleteDatabase('autopilot');
          if (typeof chrome !== 'undefined' && chrome.storage) {
            await chrome.storage.local.clear();
            await chrome.storage.session?.clear();
          }
          window.location.reload();
        }}
      />
    </Section>
  );
}

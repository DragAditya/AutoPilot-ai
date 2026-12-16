import { type FormEvent, useState } from 'react';
import { KeyRound, Lock, Trash2 } from 'lucide-react';
import { audit } from '@/core/audit';
import { revokeOrigin } from '@/core/net';
import type { Settings } from '@/core/settings';
import { checkPassphrase, changePassphrase, lock, rotateRecoveryKey } from '@/core/vault';
import { credentials, providers } from '@/ai/registry';
import { errorMessage, shortDate } from '@/ui/format';
import { RecoveryKeySave } from '@/ui/Gate';
import { useAsync, useSettings, useStoreList, useVaultStatus } from '@/ui/hooks';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  KeyValue,
  LiveText,
  PageHeader,
  PasswordInput,
  Section,
  Select,
  Spinner,
  StatusDot,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Table,
  useToast,
} from '@/ui/kit';

const PURPOSE_LABEL: Record<Settings['approvedOrigins'][number]['purpose'], string> = {
  provider: 'AI provider',
  integration: 'Integration',
  docs: 'Documentation',
  sync: 'Sync',
};

const AUTO_LOCK_OPTIONS = [
  { value: 0, label: 'Only when the browser closes' },
  { value: 5, label: 'After 5 minutes' },
  { value: 15, label: 'After 15 minutes' },
  { value: 30, label: 'After 30 minutes' },
  { value: 60, label: 'After 1 hour' },
  { value: 240, label: 'After 4 hours' },
];

const PERMISSION_REASONS: Record<string, string> = {
  storage: 'Keeps your settings and the encrypted vault on this device.',
  unlimitedStorage: 'Lets the vault grow past the browser’s default storage quota, for example when you add documents.',
  sidePanel: 'Shows AutoPilot in the browser’s side panel.',
  activeTab: 'Lets AutoPilot see the tab you are on, and only after you click the toolbar button or open the side panel there.',
  alarms: 'Lets AutoPilot run something on a timer while none of its pages are open.',
  offscreen: 'Lets AutoPilot open a hidden extension page for work the background script cannot do by itself.',
  identity: 'Lets you sign in to Google for Drive sync. It is only used if you turn sync on.',
  notifications: 'Shows a system notification when something needs your attention.',
};

const ORIGIN_REASONS: Record<string, string> = {
  'https://generativelanguage.googleapis.com/*': 'Google Gemini API, so a Gemini provider works without an extra prompt.',
  'https://www.googleapis.com/*': 'Google Drive API, used only for sync and only if you turn it on.',
  'https://oauth2.googleapis.com/*': 'Google sign-in, needed to connect Google Drive for sync if you turn it on.',
};

export function SecurityPage() {
  const [settings, update] = useSettings();
  return (
    <>
      <PageHeader
        title="Security"
        description="How your vault is protected, which addresses AutoPilot may contact, and what the browser lets it do."
      />
      <VaultSection settings={settings} update={update} />
      <AllowedAddresses settings={settings} />
      <SavedCredentials />
      <BrowserPermissions />
      <Section title="Sync and backup">
        <Card>
          <p className="text-[13px] leading-[1.55] text-ink-soft">
            You can download an encrypted backup file or keep an encrypted copy in your own Google Drive. Either way the data is locked on this device
            first, and only your passphrase or recovery key can open it. Sync is off until you connect it.{' '}
            <a href="#/settings" className="text-accent underline underline-offset-2">
              Set up backup and sync in Settings
            </a>
          </p>
        </Card>
      </Section>
    </>
  );
}

// --- Vault ---------------------------------------------------------------------------

function VaultSection({ settings, update }: { settings: Settings | null; update: ReturnType<typeof useSettings>[1] }) {
  const status = useVaultStatus();
  const toast = useToast();
  const [changing, setChanging] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);

  return (
    <Section title="Vault">
      <Card className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <KeyValue
            items={[
              {
                label: 'Status',
                value: <StatusDot tone={status === 'unlocked' ? 'ok' : 'neutral'}>{status === 'unlocked' ? 'Unlocked on this device' : status === 'locked' ? 'Locked' : 'Checking'}</StatusDot>,
              },
              { label: 'Encryption', value: 'AES-256-GCM, unlocked by a key derived from your passphrase (PBKDF2, SHA-256)' },
            ]}
          />
          <Button icon={Lock} onClick={() => void lock()}>
            Lock now
          </Button>
        </div>

        <Field label="Lock automatically" hint="Lock the vault after this long without activity. Closing the browser always locks it.">
          <Select
            className="sm:max-w-xs"
            value={settings?.autoLockMinutes ?? 0}
            disabled={!settings}
            onChange={async (e) => {
              await update({ autoLockMinutes: Number(e.target.value) });
              toast.show('Auto-lock updated.', 'ok');
            }}
          >
            {AUTO_LOCK_OPTIONS.some((o) => o.value === settings?.autoLockMinutes) || !settings ? null : (
              <option value={settings.autoLockMinutes}>After {settings.autoLockMinutes} minutes</option>
            )}
            {AUTO_LOCK_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>

        <div className="flex flex-col gap-4 border-t border-line pt-5 sm:flex-row sm:gap-8">
          <div className="flex-1">
            <p className="text-[13px] font-medium text-ink">Passphrase</p>
            <p className="mt-1 mb-3 text-xs leading-5 text-ink-soft">Changing it locks every open AutoPilot window, including the side panel. Unlock again with the new one.</p>
            <Button size="sm" onClick={() => setChanging(true)}>
              Change passphrase
            </Button>
          </div>
          <div className="flex-1">
            <p className="text-[13px] font-medium text-ink">Recovery key</p>
            <p className="mt-1 mb-3 text-xs leading-5 text-ink-soft">Get a new key if you lost the old one or think someone else has seen it. The old key stops working.</p>
            <Button size="sm" icon={KeyRound} onClick={() => setConfirmRotate(true)}>
              Issue a new recovery key
            </Button>
          </div>
        </div>
      </Card>

      {changing && <ChangePassphraseDialog onClose={() => setChanging(false)} />}

      <ConfirmDialog
        open={confirmRotate}
        onClose={() => setConfirmRotate(false)}
        title="Issue a new recovery key?"
        body={<p>Your current recovery key stops working straight away. The new one is shown once, so have somewhere ready to save it.</p>}
        confirmLabel="Issue new key"
        onConfirm={async () => {
          const { recoveryKey } = await rotateRecoveryKey();
          setNewKey(recoveryKey);
        }}
      />

      <Dialog open={newKey !== null} onClose={() => {}} busy title="Your new recovery key" size="md">
        {newKey && (
          <RecoveryKeySave
            title="Save your new recovery key"
            recoveryKey={newKey}
            doneLabel="Done"
            onDone={() => {
              setNewKey(null);
              toast.show('New recovery key saved. The old one no longer works.', 'ok');
            }}
          />
        )}
      </Dialog>
    </Section>
  );
}

function ChangePassphraseDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const problem = next ? checkPassphrase(next) : null;
  const mismatch = confirm.length > 0 && confirm !== next;
  const ready = !!current && !!next && !problem && confirm === next;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      await changePassphrase(current, next);
      toast.show('Passphrase changed. Unlock with your new passphrase.', 'ok');
      onClose();
    } catch (err) {
      setError(errorMessage(err, 'The passphrase could not be changed.'));
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      busy={busy}
      title="Change passphrase"
      description="Every open AutoPilot window will lock when you save, and you will unlock again with the new passphrase. Your recovery key keeps working."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form="change-pass" loading={busy} disabled={!ready}>
            Change and lock
          </Button>
        </>
      }
    >
      <form id="change-pass" onSubmit={submit} noValidate className="flex flex-col gap-4">
        <Field label="Current passphrase">
          <PasswordInput value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" data-autofocus />
        </Field>
        <Field label="New passphrase" error={problem ?? undefined}>
          <PasswordInput value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
        </Field>
        <Field label="Type the new passphrase again" error={mismatch ? 'The two passphrases do not match yet.' : undefined}>
          <PasswordInput value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
        </Field>
        <LiveText tone="danger">{error}</LiveText>
      </form>
    </Dialog>
  );
}

// --- Allowed addresses -------------------------------------------------------------------

function requiredOrigins(): string[] {
  try {
    return chrome.runtime.getManifest().host_permissions ?? [];
  } catch {
    return [];
  }
}

function AllowedAddresses({ settings }: { settings: Settings | null }) {
  const toast = useToast();
  const [revoking, setRevoking] = useState<string | null>(null);
  const list = settings?.approvedOrigins ?? [];

  const revoke = async (origin: string) => {
    await revokeOrigin(origin);
    const pattern = `${origin}/*`;
    if (typeof chrome !== 'undefined' && chrome.permissions?.remove && !requiredOrigins().includes(pattern)) {
      try {
        await chrome.permissions.remove({ origins: [pattern] });
      } catch {
        // The browser may refuse to drop a permission it considers required. The approval list above is what AutoPilot checks.
      }
    }
    toast.show(`AutoPilot will no longer contact ${origin}.`, 'ok');
  };

  return (
    <Section
      title="Allowed addresses"
      description="AutoPilot only sends requests to addresses you have allowed. They are added when you save a provider or connect a service, never by a web page or a model."
    >
      {!settings ? (
        <Spinner label="Loading" />
      ) : list.length === 0 ? (
        <EmptyState title="No addresses allowed yet" body="When you add a provider or connect a service, its address appears here so you can see it and revoke it later." />
      ) : (
        <Table label="Allowed addresses">
          <THead>
            <TR>
              <TH>Address</TH>
              <TH>Used for</TH>
              <TH>Added</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {list.map((o) => (
              <TR key={o.origin}>
                <TD>
                  <span className="font-mono text-xs break-all">{o.origin}</span>
                  {o.local && (
                    <Badge tone="warn" className="ml-2">
                      This computer
                    </Badge>
                  )}
                </TD>
                <TD className="text-ink-soft">{PURPOSE_LABEL[o.purpose]}</TD>
                <TD className="whitespace-nowrap text-ink-soft">{shortDate(o.addedAt)}</TD>
                <TD align="right">
                  <Button size="sm" variant="ghost" onClick={() => setRevoking(o.origin)} aria-label={`Revoke ${o.origin}`}>
                    Revoke
                  </Button>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      <ConfirmDialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title="Revoke this address?"
        body={
          <p>
            AutoPilot will stop sending requests to <span className="font-mono text-ink">{revoking}</span>. Anything that uses it, such as a provider,
            stops working until you allow it again by saving that provider or service.
          </p>
        }
        confirmLabel="Revoke"
        tone="danger"
        onConfirm={() => (revoking ? revoke(revoking) : undefined)}
      />
    </Section>
  );
}

// --- Credentials ------------------------------------------------------------------------------

function SavedCredentials() {
  const toast = useToast();
  const creds = useStoreList(credentials);
  const provs = useStoreList(providers);
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null);
  // Keep only what is safe to show. The secret never reaches the render.
  const rows = creds.items.map((c) => ({ id: c.id, label: c.label, ownerId: c.ownerId, origin: c.origin }));
  const owner = (id: string) => provs.items.find((p) => p.id === id)?.name;

  return (
    <Section title="Saved credentials" description="API keys and tokens stored in your vault. Each one is only ever sent to the address shown next to it. They are never displayed again after saving.">
      {creds.loading ? (
        <Spinner label="Loading" />
      ) : creds.error ? (
        <p className="text-[13px] text-danger">{creds.error}</p>
      ) : rows.length === 0 ? (
        <EmptyState title="No credentials saved" body="Keys you enter for providers or integrations will be listed here." />
      ) : (
        <Table label="Saved credentials">
          <THead>
            <TR>
              <TH>Credential</TH>
              <TH>Belongs to</TH>
              <TH>Sent only to</TH>
              <TH align="right">
                <span className="sr-only">Actions</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {rows.map((r) => (
              <TR key={r.id}>
                <TD>{r.label}</TD>
                <TD className="text-ink-soft">{owner(r.ownerId) ?? 'An integration'}</TD>
                <TD>
                  <span className="font-mono text-xs break-all text-ink-soft">{r.origin}</span>
                </TD>
                <TD align="right">
                  <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setRemoving({ id: r.id, label: r.label })} aria-label={`Remove ${r.label}`}>
                    Remove
                  </Button>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove this credential?"
        body={<p>{removing?.label} is deleted from this device. Whatever used it stops working until you enter it again.</p>}
        confirmLabel="Remove"
        tone="danger"
        onConfirm={async () => {
          if (!removing) return;
          await credentials.remove(removing.id);
          await audit('credential.removed', `Removed saved credential: ${removing.label}`, 'security');
          toast.show(`Removed ${removing.label}.`, 'ok');
        }}
      />
    </Section>
  );
}

// --- Browser permissions -----------------------------------------------------------------------

function BrowserPermissions() {
  const [settings] = useSettings();
  const held = useAsync(async () => {
    if (typeof chrome === 'undefined' || !chrome.permissions?.getAll) return null;
    return chrome.permissions.getAll();
  }, []);
  const approved = settings?.approvedOrigins ?? [];

  return (
    <Section title="Browser permissions" description="What the browser currently allows AutoPilot to do, read live from the browser, and why each one is needed.">
      {held.loading ? (
        <Spinner label="Loading" />
      ) : !held.data ? (
        <p className="text-[13px] text-ink-soft">The browser permissions API is not available here, so this list cannot be shown.</p>
      ) : (
        <Card padded={false}>
          <ul className="divide-y divide-line">
            {(held.data.permissions ?? []).map((p) => (
              <li key={p} className="grid gap-1 px-4 py-2.5 text-[13px] sm:grid-cols-[180px_1fr]">
                <span className="font-mono text-xs text-ink">{p}</span>
                <span className="text-ink-soft">{PERMISSION_REASONS[p] ?? 'No description has been written for this permission yet.'}</span>
              </li>
            ))}
            {(held.data.origins ?? []).map((o) => {
              const origin = o.replace(/\/\*$/, '');
              const mine = approved.find((a) => a.origin === origin);
              return (
                <li key={o} className="grid gap-1 px-4 py-2.5 text-[13px] sm:grid-cols-[180px_1fr]">
                  <span className="font-mono text-xs break-all text-ink">{o}</span>
                  <span className="text-ink-soft">
                    {ORIGIN_REASONS[o] ?? (mine ? `You allowed this for: ${PURPOSE_LABEL[mine.purpose].toLowerCase()}.` : 'Access to this site, granted when you allowed it.')}
                  </span>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
    </Section>
  );
}

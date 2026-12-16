import { type ChangeEvent, type FormEvent, useRef, useState } from 'react';
import { Cloud, Copy, Download, Upload } from 'lucide-react';
import { type Bundle, type MergeResult, DifferentVaultError, exportBundle, mergeBundle, parseBundle } from '@/sync/bundle';
import { type SyncOutcome, connectDrive, disconnectDrive, redirectUri, syncNow } from '@/sync/drive';
import { absoluteTime, errorMessage, plural, relativeTime, shortDate } from '@/ui/format';
import { useSettings } from '@/ui/hooks';
import { Button, Card, ConfirmDialog, Field, Input, KeyValue, LiveText, Section, Spinner, StatusDot, type Tone, useToast } from '@/ui/kit';

const CLIENT_ID_RE = /^[\w.-]+\.apps\.googleusercontent\.com$/;

function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function safeRedirectUri(): string | null {
  try {
    if (typeof chrome === 'undefined' || !chrome.identity?.getRedirectURL) return null;
    return redirectUri();
  } catch {
    return null;
  }
}

type Report = { tone: Tone; text: string; conflicts?: number } | null;

function describeMerge(r: MergeResult, prefix: string): Report {
  return {
    tone: 'ok',
    text: `${prefix} ${plural(r.pulled, 'item')} received, ${plural(r.kept, 'item')} already up to date or newer here, ${plural(r.deleted, 'item')} deleted.`,
    conflicts: r.conflicts,
  };
}

function ReportText({ report }: { report: Report }) {
  return (
    <LiveText tone={report?.tone ?? 'neutral'}>
      {report?.text}
      {report?.conflicts ? (
        <>
          {' '}
          <a href="#/memory" className="text-accent underline underline-offset-2">
            {plural(report.conflicts, 'detail was', 'details were')} changed on two devices; review {report.conflicts === 1 ? 'it' : 'them'} in Memory
          </a>
          .
        </>
      ) : null}
    </LiveText>
  );
}

export function SyncSection() {
  return (
    <Section
      title="Backup and sync"
      description="Your data is encrypted on this device before it leaves it. Google only stores an unreadable file in a private app folder of your own Drive. Your passphrase or recovery key is what opens it on another device; your Google password is not."
    >
      <div className="flex flex-col gap-4">
        <LocalBackup />
        <DriveSync />
      </div>
    </Section>
  );
}

// --- Backup file ------------------------------------------------------------------------

function LocalBackup() {
  const [settings] = useSettings();
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<Report>(null);
  const [pending, setPending] = useState<{ bundle: Bundle; fileName: string } | null>(null);
  const [restoreStatus, setRestoreStatus] = useState<Report>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const download = async () => {
    setExporting(true);
    setExportStatus(null);
    try {
      const text = await exportBundle();
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `autopilot-backup-${localDate()}.autopilot`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setExportStatus({ tone: 'ok', text: 'Backup file created. Keep it somewhere safe; it can only be opened with your passphrase or recovery key.' });
    } catch (e) {
      setExportStatus({ tone: 'danger', text: errorMessage(e, 'The backup could not be created.') });
    } finally {
      setExporting(false);
    }
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setRestoreStatus(null);
    if (file.size > 100 * 1024 * 1024) return setRestoreStatus({ tone: 'danger', text: 'That file is too large to be an AutoPilot backup.' });
    try {
      const bundle = parseBundle(await file.text());
      setPending({ bundle, fileName: file.name });
    } catch (err) {
      setRestoreStatus({ tone: 'danger', text: errorMessage(err, 'That file could not be read.') });
    }
  };

  return (
    <Card className="flex flex-col gap-4">
      <div>
        <h3 className="text-[13px] font-semibold text-ink">Backup file</h3>
        <p className="mt-0.5 text-xs leading-5 text-ink-soft">
          Save an encrypted copy of your vault to a file, or bring one back in. Restoring merges: for each item the newer version wins, and nothing
          newer on this device is overwritten.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button icon={Download} onClick={() => void download()} loading={exporting}>
          Download encrypted backup
        </Button>
        <Button icon={Upload} onClick={() => fileRef.current?.click()}>
          Restore from a backup file
        </Button>
        <input ref={fileRef} type="file" accept=".autopilot,application/json" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => void onFile(e)} />
      </div>
      <ReportText report={exportStatus} />
      <ReportText report={restoreStatus} />
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title="Restore this backup?"
        body={
          pending && (
            <p>
              <span className="font-mono text-ink">{pending.fileName}</span>, made on {shortDate(pending.bundle.exportedAt)}, will be merged into this
              device. Items that are newer here are kept; items deleted in the backup after their last change here are deleted.
            </p>
          )
        }
        confirmLabel="Restore"
        onConfirm={async () => {
          if (!pending) return;
          try {
            const r = await mergeBundle(pending.bundle, settings?.sync.lastSyncAt ?? 0);
            setRestoreStatus(describeMerge(r, 'Restored.'));
          } catch (e) {
            // DifferentVaultError carries a plain explanation of its own.
            setRestoreStatus({ tone: 'danger', text: e instanceof DifferentVaultError ? e.message : errorMessage(e, 'The backup could not be restored.') });
          }
        }}
      />
    </Card>
  );
}

// --- Google Drive ----------------------------------------------------------------------

function DriveSync() {
  const [settings, update] = useSettings();
  const toast = useToast();
  const [clientId, setClientId] = useState<string | null>(null);
  const [clientError, setClientError] = useState('');
  const [busy, setBusy] = useState<'connect' | 'sync' | 'disconnect' | null>(null);
  const [status, setStatus] = useState<Report>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const redirect = safeRedirectUri();

  if (!settings) return <Spinner label="Loading sync settings" />;

  const sync = settings.sync;
  const savedId = sync.googleClientId.trim();
  const idValue = clientId ?? sync.googleClientId;
  const idValid = CLIENT_ID_RE.test(savedId);

  const saveId = async (e: FormEvent) => {
    e.preventDefault();
    const v = idValue.trim();
    if (!CLIENT_ID_RE.test(v)) return setClientError('A Google client ID ends with .apps.googleusercontent.com. Copy it from Google Cloud Console.');
    setClientError('');
    try {
      await update((s) => ({ sync: { ...s.sync, googleClientId: v } }));
      setClientId(null);
      toast.show('Client ID saved.', 'ok');
    } catch (err) {
      setClientError(errorMessage(err));
    }
  };

  const connect = async () => {
    setBusy('connect');
    setStatus(null);
    try {
      await connectDrive();
      setStatus({ tone: 'ok', text: 'Connected to Google Drive. Nothing has been synced yet; press Sync now to make the first copy.' });
    } catch (e) {
      setStatus({ tone: 'danger', text: errorMessage(e, 'Google Drive could not be connected.') });
    } finally {
      setBusy(null);
    }
  };

  const runSync = async () => {
    setBusy('sync');
    setStatus(null);
    try {
      const r: SyncOutcome = await syncNow({ interactive: true });
      if (r.needsUnlock) {
        setStatus({ tone: 'warn', text: 'A vault was found in your Drive and set up on this device. Unlock it with your passphrase or recovery key, then sync again.' });
      } else {
        const merged = describeMerge(r, 'Synced.');
        setStatus(merged && { ...merged, text: `${merged.text}${r.pushed ? ' An updated copy was saved to Drive.' : ''}` });
      }
    } catch (e) {
      setStatus({ tone: 'danger', text: `Sync did not complete: ${errorMessage(e)}` });
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy('disconnect');
    setStatus(null);
    try {
      await disconnectDrive();
      setStatus({ tone: 'neutral', text: 'Disconnected. The encrypted file stays in your Drive’s private app folder; data on this device is not touched.' });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-ink">
            <Cloud size={16} strokeWidth={1.75} aria-hidden="true" className="text-ink-soft" />
            Google Drive
          </h3>
          <p className="mt-0.5 text-xs leading-5 text-ink-soft">Keeps an encrypted copy in your own Drive so another browser can pick up where this one left off.</p>
        </div>
        <StatusDot tone={sync.enabled ? 'ok' : 'neutral'}>{sync.enabled ? 'Connected' : 'Not connected'}</StatusDot>
      </div>

      <KeyValue
        items={[
          {
            label: 'Last sync',
            value: sync.lastSyncAt ? (
              <time dateTime={new Date(sync.lastSyncAt).toISOString()} title={absoluteTime(sync.lastSyncAt)}>
                {relativeTime(sync.lastSyncAt)}
              </time>
            ) : (
              <span className="text-ink-soft">Never</span>
            ),
          },
          { label: 'Last error', value: sync.lastError ? <span className="break-words text-danger">{sync.lastError}</span> : <span className="text-ink-soft">None</span> },
        ]}
      />

      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <p className="text-[13px] font-medium text-ink">Setting it up</p>
        <ol className="list-decimal pl-5 text-[13px] leading-[1.55] text-ink-soft">
          <li>In Google Cloud Console, create an OAuth client ID of type “Web application”.</li>
          <li>Enable the Google Drive API for that project.</li>
          <li>Add the redirect address below to the client’s authorised redirect URIs, then paste the client ID here.</li>
        </ol>
        <Field label="Redirect address" hint={redirect ? undefined : 'This browser does not offer Google sign-in for extensions, so Drive sync is not available here.'}>
          <div className="flex gap-2">
            <Input readOnly value={redirect ?? 'Not available in this browser'} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            <Button
              icon={Copy}
              disabled={!redirect}
              onClick={() => {
                if (!redirect) return;
                navigator.clipboard.writeText(redirect).then(
                  () => toast.show('Redirect address copied.', 'ok'),
                  () => toast.show('Could not copy. Select the address and copy it by hand.', 'danger'),
                );
              }}
            >
              Copy
            </Button>
          </div>
        </Field>
        <form onSubmit={(e) => void saveId(e)} noValidate className="flex items-start gap-2">
          <Field label="OAuth client ID" error={clientError} className="flex-1">
            <Input
              value={idValue}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="1234567890-abc.apps.googleusercontent.com"
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              className="font-mono text-xs"
            />
          </Field>
          <Button type="submit" className="mt-[22px]" disabled={idValue.trim() === savedId}>
            Save
          </Button>
        </form>
      </div>

      <div className="flex flex-col gap-2 border-t border-line pt-4">
        <div className="flex flex-wrap gap-2">
          {!sync.enabled ? (
            <Button variant="primary" onClick={() => void connect()} loading={busy === 'connect'} disabled={!idValid || !redirect || busy !== null}>
              Connect Google Drive
            </Button>
          ) : (
            <>
              <Button variant="primary" onClick={() => void runSync()} loading={busy === 'sync'} disabled={busy !== null}>
                Sync now
              </Button>
              <Button variant="ghost" onClick={() => setConfirmDisconnect(true)} disabled={busy !== null}>
                Disconnect
              </Button>
            </>
          )}
        </div>
        {!sync.enabled && !idValid && <p className="text-xs leading-5 text-ink-soft">Save a client ID first to connect.</p>}
        <ReportText report={busy === 'sync' ? { tone: 'neutral', text: 'Syncing…' } : status} />
      </div>

      <ConfirmDialog
        open={confirmDisconnect}
        onClose={() => setConfirmDisconnect(false)}
        title="Disconnect Google Drive?"
        body={<p>AutoPilot stops syncing and asks Google to cancel its access. The encrypted file in your Drive and the data on this device are kept.</p>}
        confirmLabel="Disconnect"
        onConfirm={disconnect}
      />
    </Card>
  );
}

import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { Check, Copy, Download, KeyRound, Lock } from 'lucide-react';
import { updateSettings } from '@/core/settings';
import { forgetAllStores } from '@/core/store';
import { UnlockThrottledError, checkPassphrase, createVault, recoverWithKey, rotateRecoveryKey, unlock } from '@/core/vault';
import { errorMessage } from './format';
import { useInterval, useSettings, useVaultStatus } from './hooks';
import { Button, Field, Input, LiveText, Notice, PasswordInput, Spinner, cx } from './kit';

/**
 * Wraps any extension page. Shows first-run setup, the unlock form or the
 * page itself, depending on the vault. `compact` suits the side panel and popup.
 */
export function Gate({ children, compact = false }: { children: ReactNode; compact?: boolean }) {
  const status = useVaultStatus();
  const [settings] = useSettings();
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  // Drop decrypted values held by this page as soon as the vault locks.
  useEffect(() => {
    if (status === 'locked') forgetAllStores();
  }, [status]);

  // A device set up from a backup file: bring the data in right after the first unlock.
  useEffect(() => {
    if (status !== 'unlocked') return;
    void import('@/sync/restore').then((m) => m.finishPendingRestore()).catch(() => undefined);
  }, [status]);

  const finish = async () => {
    await updateSettings({ onboarded: true });
    setPendingKey(null);
  };

  if (pendingKey) {
    return (
      <Shell compact={compact}>
        <RecoveryKeySave recoveryKey={pendingKey} onDone={finish} compact={compact} />
      </Shell>
    );
  }
  if (status === undefined || (status === 'unlocked' && settings === null)) {
    return (
      <div className="flex h-full min-h-40 items-center justify-center text-ink-soft">
        <Spinner label="Loading" />
      </div>
    );
  }
  if (status === 'uninitialised' || creating) {
    return (
      <Shell compact={compact}>
        <SetupForm
          compact={compact}
          onCreating={setCreating}
          onCreated={(key) => {
            setPendingKey(key);
            setCreating(false);
          }}
        />
      </Shell>
    );
  }
  if (status === 'locked') {
    return (
      <Shell compact={compact}>
        <UnlockForm compact={compact} />
      </Shell>
    );
  }
  if (settings && !settings.onboarded) {
    return (
      <Shell compact={compact}>
        <FinishSetup onKey={setPendingKey} />
      </Shell>
    );
  }
  return <>{children}</>;
}

function Shell({ children, compact }: { children: ReactNode; compact: boolean }) {
  return (
    <main className={cx('flex min-h-full w-full justify-center', compact ? 'px-4 py-6' : 'px-6 py-16')}>
      <div className={cx('w-full', compact ? 'max-w-sm' : 'max-w-[420px]')}>
        <p className="mb-6 text-[13px] font-semibold tracking-tight text-ink">AutoPilot AI</p>
        {children}
      </div>
    </main>
  );
}

function Heading({ title, body }: { title: string; body?: ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">{title}</h1>
      {body && <div className="mt-2 text-[13px] leading-[1.55] text-ink-soft">{body}</div>}
    </div>
  );
}

// --- First run ------------------------------------------------------------------

function SetupForm({ onCreated, onCreating, compact }: { onCreated: (key: string) => void; onCreating: (b: boolean) => void; compact: boolean }) {
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const problem = pass ? checkPassphrase(pass) : null;
  const mismatch = confirm.length > 0 && confirm !== pass;
  const ready = pass.length > 0 && !problem && confirm === pass;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    onCreating(true);
    try {
      const { recoveryKey } = await createVault(pass);
      setPass('');
      setConfirm('');
      onCreated(recoveryKey);
    } catch (err) {
      onCreating(false);
      setError(errorMessage(err, 'The vault could not be created.'));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading
        title="Set up your vault"
        body={
          <p>
            Everything AutoPilot remembers for you is encrypted on this device with a passphrase only you know. It stays on this device unless you turn on
            encrypted backup, and AutoPilot cannot reset it for you. If you forget it, the recovery key on the next screen is the only way back in.
          </p>
        }
      />
      <div className="flex flex-col gap-4">
        <Field
          label="Passphrase"
          hint={!pass ? 'At least 10 characters. A short sentence works well.' : undefined}
          error={problem ?? undefined}
        >
          <PasswordInput value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" data-autofocus autoFocus={!compact} />
        </Field>
        {pass && !problem && <LiveText tone="ok">That passphrase is long and varied enough.</LiveText>}
        <Field label="Type it again" error={mismatch ? 'The two passphrases do not match yet.' : undefined}>
          <PasswordInput value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
        </Field>
        <LiveText tone="danger">{error}</LiveText>
        <Button type="submit" variant="primary" disabled={!ready} loading={busy} className="w-full">
          {busy ? 'Creating vault' : 'Create vault'}
        </Button>
        <RestoreFromBackup onError={setError} />
      </div>
    </form>
  );
}

/** For a second device: start from an encrypted backup file instead of an empty vault. */
function RestoreFromBackup({ onError }: { onError: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 80 * 1024 * 1024) return onError('That file is too large to be an AutoPilot backup.');
    setBusy(true);
    onError('');
    try {
      const { beginRestore } = await import('@/sync/restore');
      await beginRestore(await file.text());
    } catch (err) {
      onError(errorMessage(err, 'That backup could not be used.'));
      setBusy(false);
    }
  };
  return (
    <div className="border-t border-line pt-4 text-[13px] leading-[1.55] text-ink-soft">
      <p>Already use AutoPilot on another device? Start from a backup file instead. You will unlock it with the same passphrase or recovery key.</p>
      <label className="mt-2 inline-flex cursor-pointer items-center gap-2 rounded-md border border-line-strong px-3 py-1.5 text-[13px] font-medium text-ink transition-colors duration-150 hover:bg-raised focus-within:outline focus-within:outline-2 focus-within:outline-accent">
        <input type="file" accept=".autopilot,.json,application/json" className="sr-only" disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} />
        {busy ? 'Reading backup' : 'Restore from a backup file'}
      </label>
    </div>
  );
}

/** Shows a recovery key once, with Copy and Download, and requires a confirmation. */
export function RecoveryKeySave({
  recoveryKey,
  onDone,
  doneLabel = 'Continue',
  compact = false,
  title = 'Save your recovery key',
}: {
  recoveryKey: string;
  onDone: () => Promise<void> | void;
  doneLabel?: string;
  compact?: boolean;
  title?: string;
}) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied(true);
      setStatus('Copied to the clipboard. Paste it somewhere safe, then clear your clipboard.');
    } catch {
      setStatus('Copying was blocked by the browser. Select the key and copy it by hand.');
    }
  };

  const download = () => {
    const text = [
      'AutoPilot AI recovery key',
      '',
      recoveryKey,
      '',
      `Created ${new Date().toLocaleString()}.`,
      'This key unlocks your AutoPilot vault if you forget your passphrase.',
      'Keep it somewhere private. Anyone with this key and access to your browser profile can read your vault.',
      '',
    ].join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'autopilot-recovery-key.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus('Downloaded autopilot-recovery-key.txt. Move it somewhere safe, such as a password manager or a printed copy.');
  };

  const done = async () => {
    setBusy(true);
    try {
      await onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <Heading
        title={title}
        body={
          <p>
            If you forget your passphrase, this key is the only way to get back into your vault. It is shown once and is not stored anywhere you can
            see it again. Write it down or save it in a password manager.
          </p>
        }
      />
      <div
        className={cx(
          'rounded-md border border-line-strong bg-raised px-3 py-3 font-mono leading-6 tracking-wide text-ink break-all select-all',
          compact ? 'text-[13px]' : 'text-sm',
        )}
        aria-label="Recovery key"
      >
        {recoveryKey}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button icon={copied ? Check : Copy} onClick={copy} size="sm">
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <Button icon={Download} onClick={download} size="sm">
          Download .txt
        </Button>
      </div>
      <LiveText className="mt-2">{status}</LiveText>
      <label className="mt-6 flex cursor-pointer items-start gap-2.5 text-[13px] text-ink">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="mt-[3px] size-3.5 shrink-0 accent-[var(--color-accent)]" />
        <span>I saved my recovery key somewhere safe</span>
      </label>
      <Button variant="primary" className="mt-4 w-full" disabled={!saved} loading={busy} onClick={done}>
        {doneLabel}
      </Button>
    </div>
  );
}

function FinishSetup({ onKey }: { onKey: (key: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const issue = async () => {
    setBusy(true);
    setError('');
    try {
      onKey((await rotateRecoveryKey()).recoveryKey);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  return (
    <div>
      <Heading
        title="Finish setting up"
        body={
          <p>
            Your vault exists, but saving the recovery key was never confirmed. Get a new recovery key now so you can still get in if you forget your
            passphrase. Any earlier key stops working.
          </p>
        }
      />
      <Button variant="primary" icon={KeyRound} onClick={issue} loading={busy} className="w-full">
        Show a new recovery key
      </Button>
      <LiveText tone="danger" className="mt-2">
        {error}
      </LiveText>
    </div>
  );
}

// --- Unlock and recover -----------------------------------------------------------

function useThrottle() {
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(Date.now());
  useInterval(
    () => {
      setNow(Date.now());
      if (Date.now() >= retryAt) setRetryAt(0);
    },
    retryAt ? 500 : null,
  );
  const remaining = retryAt ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
  return {
    remaining,
    catchThrottle(e: unknown): boolean {
      if (e instanceof UnlockThrottledError) {
        setRetryAt(e.retryAt);
        setNow(Date.now());
        return true;
      }
      return false;
    },
  };
}

function UnlockForm({ compact }: { compact: boolean }) {
  const [mode, setMode] = useState<'unlock' | 'recover'>('unlock');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const throttle = useThrottle();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pass || throttle.remaining) return;
    setBusy(true);
    setError('');
    try {
      await unlock(pass);
      setPass('');
    } catch (err) {
      if (!throttle.catchThrottle(err)) setError(errorMessage(err, 'Unlocking failed.'));
      setBusy(false);
    }
  };

  if (mode === 'recover') return <RecoverForm onBack={() => setMode('unlock')} />;

  return (
    <form onSubmit={submit} noValidate>
      <Heading title="Unlock AutoPilot" body={<p>Your vault is locked. Enter your passphrase to use your saved data on this device.</p>} />
      <div className="flex flex-col gap-4">
        <Field label="Passphrase">
          <PasswordInput value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" autoFocus={!compact} />
        </Field>
        <LiveText tone="danger">
          {throttle.remaining > 0
            ? `Too many wrong attempts. You can try again in ${throttle.remaining} second${throttle.remaining === 1 ? '' : 's'}.`
            : error}
        </LiveText>
        <Button type="submit" variant="primary" icon={Lock} loading={busy} disabled={!pass || throttle.remaining > 0} className="w-full">
          Unlock
        </Button>
        <button type="button" onClick={() => setMode('recover')} className="self-start text-[13px] text-ink-soft underline-offset-4 hover:text-ink hover:underline">
          Forgot passphrase?
        </button>
      </div>
    </form>
  );
}

function RecoverForm({ onBack }: { onBack: () => void }) {
  const [key, setKey] = useState('');
  const [pass, setPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const throttle = useThrottle();
  const problem = pass ? checkPassphrase(pass) : null;
  const mismatch = confirm.length > 0 && confirm !== pass;
  const ready = key.trim().length > 0 && pass.length > 0 && !problem && confirm === pass && !throttle.remaining;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      await recoverWithKey(key, pass);
    } catch (err) {
      if (!throttle.catchThrottle(err)) setError(errorMessage(err, 'Recovery failed.'));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <Heading
        title="Recover with your recovery key"
        body={<p>Enter the recovery key you saved when you set up AutoPilot, then choose a new passphrase. Your data stays as it is.</p>}
      />
      <div className="flex flex-col gap-4">
        <Field label="Recovery key">
          <Input value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} className="font-mono" autoFocus />
        </Field>
        <Field label="New passphrase" error={problem ?? undefined}>
          <PasswordInput value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
        </Field>
        <Field label="Type it again" error={mismatch ? 'The two passphrases do not match yet.' : undefined}>
          <PasswordInput value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
        </Field>
        <LiveText tone="danger">
          {throttle.remaining > 0 ? `Too many wrong attempts. You can try again in ${throttle.remaining} seconds.` : error}
        </LiveText>
        <Button type="submit" variant="primary" loading={busy} disabled={!ready} className="w-full">
          Recover and unlock
        </Button>
        <button type="button" onClick={onBack} className="self-start text-[13px] text-ink-soft underline-offset-4 hover:text-ink hover:underline">
          Back to unlock
        </button>
        <Notice>
          <p>Without the recovery key or the passphrase, nobody can open this vault, including the people who make AutoPilot.</p>
        </Notice>
      </div>
    </form>
  );
}

import { type FormEvent, useState } from 'react';
import { CircleAlert, KeyRound, LogIn } from 'lucide-react';
import { credentials } from '@/ai/registry';
import { approveOrigin, requestHostAccess } from '@/core/net';
import type { Integration } from '@/integrations/model';
import { authorizeOAuth2 } from '@/integrations/oauth';
import { revokeCredential, setCredential } from '@/integrations/registry';
import { errorMessage } from '@/ui/format';
import { useAsync, useStoreVersion } from '@/ui/hooks';
import { Button, Card, ConfirmDialog, Field, Input, KeyValue, LiveText, Notice, PasswordInput, Section, Spinner, type Tone, useToast } from '@/ui/kit';
import { authInWords, originOf } from './shared';

function redirectAddress(): string {
  if (typeof chrome === 'undefined') return '';
  const id = (chrome as { identity?: typeof chrome.identity }).identity;
  try {
    return typeof id?.getRedirectURL === 'function' ? id.getRedirectURL('oauth2') : '';
  } catch {
    return '';
  }
}

export function CredentialsTab({ it }: { it: Integration }) {
  const toast = useToast();
  const credVersion = useStoreVersion(credentials);
  const saved = useAsync(async () => (await credentials.where('ownerId', it.id)).length > 0, [it.id, credVersion]);
  const [replacing, setReplacing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const auth = it.spec.auth;
  const origin = originOf(it.spec.baseUrl) ?? it.spec.baseUrl;

  if (auth.type === 'none') {
    return (
      <Section title="Credentials">
        <p className="text-[13px] leading-[1.55] text-ink-soft">{it.spec.name} does not need a key. If a test says otherwise, update the integration from its documentation.</p>
      </Section>
    );
  }

  const hasKey = saved.data === true;
  const what = auth.type === 'basic' ? 'login' : auth.type === 'oauth2' ? 'sign-in' : 'key';

  return (
    <>
      <Section
        title="Credentials"
        description={`Sign-in method: ${authInWords(auth)}. Whatever you enter is encrypted in your vault and only ever sent to ${origin}. It is never shown again.`}
      >
        {saved.loading && saved.data === undefined ? (
          <Spinner label="Checking for a saved key" />
        ) : saved.error ? (
          <Notice tone="danger" icon={CircleAlert} title="Your saved keys could not be read">
            <p>{saved.error}</p>
          </Notice>
        ) : hasKey && !replacing ? (
          <Card className="flex flex-wrap items-center gap-3">
            <KeyRound size={16} strokeWidth={1.75} aria-hidden="true" className="text-ok" />
            <span className="mr-auto text-[13px] text-ink">{auth.type === 'basic' ? 'A login is saved' : auth.type === 'oauth2' ? 'You are signed in' : 'A key is saved'}</span>
            <Button size="sm" onClick={() => setReplacing(true)}>
              Replace
            </Button>
            <Button size="sm" variant="danger" onClick={() => setConfirmRemove(true)}>
              Remove
            </Button>
          </Card>
        ) : auth.type === 'oauth2' ? (
          <OAuthForm it={it} onDone={() => setReplacing(false)} onCancel={hasKey ? () => setReplacing(false) : undefined} />
        ) : (
          <KeyForm it={it} onDone={() => setReplacing(false)} onCancel={hasKey ? () => setReplacing(false) : undefined} />
        )}
      </Section>
      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={`Remove the saved ${what}?`}
        body={<p>The {what} for {it.spec.name} is deleted from your vault. AutoPilot cannot use this integration until you add it again.</p>}
        confirmLabel={`Remove ${what}`}
        tone="danger"
        onConfirm={async () => {
          await revokeCredential(it.id);
          toast.show(`Removed the ${what} for ${it.spec.name}.`);
        }}
      />
    </>
  );
}

function KeyForm({ it, onDone, onCancel }: { it: Integration; onDone: () => void; onCancel?: () => void }) {
  const toast = useToast();
  const basic = it.spec.auth.type === 'basic';
  const [key, setKey] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: Tone; text: string }>({ tone: 'neutral', text: '' });
  const origin = originOf(it.spec.baseUrl);

  const ready = basic ? username.trim() !== '' && password !== '' : key.trim() !== '';

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || !origin) return;
    setBusy(true);
    setStatus({ tone: 'neutral', text: '' });
    try {
      // First await of the click, so the browser still sees the user gesture.
      const granted = await requestHostAccess(origin);
      if (!granted) {
        setStatus({ tone: 'danger', text: `The browser did not give AutoPilot access to ${origin}. Without it, the key cannot be used.` });
        return;
      }
      await setCredential(it.id, basic ? { username, password } : key);
      setKey('');
      setPassword('');
      toast.show(`Saved. Run a test to check that ${it.spec.name} accepts it.`, 'ok');
      onDone();
    } catch (err) {
      setStatus({ tone: 'danger', text: errorMessage(err, 'The key could not be saved.') });
    } finally {
      setBusy(false);
    }
  };

  const hint =
    it.spec.auth.type === 'apiKey'
      ? `Copy the API key from your ${it.spec.provider || it.spec.name} account settings.`
      : it.spec.auth.type === 'bearer'
        ? 'Paste the key or token on its own. If you paste "Bearer …", the word Bearer is removed for you.'
        : undefined;

  return (
    <Card>
      <form onSubmit={save} noValidate className="flex max-w-md flex-col gap-4">
        {basic ? (
          <>
            <Field label="Username">
              <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
            <Field label="Password">
              <PasswordInput value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
          </>
        ) : (
          <Field label={it.spec.auth.type === 'bearer' ? 'Key or token' : 'API key'} hint={hint}>
            <PasswordInput value={key} onChange={(e) => setKey(e.target.value)} />
          </Field>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loading={busy} disabled={!ready}>
            Save {basic ? 'login' : 'key'}
          </Button>
          {onCancel && (
            <Button variant="ghost" onClick={onCancel} disabled={busy}>
              Keep the saved one
            </Button>
          )}
        </div>
        <LiveText tone={status.tone}>{status.text}</LiveText>
      </form>
    </Card>
  );
}

function OAuthForm({ it, onDone, onCancel }: { it: Integration; onDone: () => void; onCancel?: () => void }) {
  const toast = useToast();
  const auth = it.spec.auth.type === 'oauth2' ? it.spec.auth : null;
  const [clientId, setClientId] = useState(auth?.clientId ?? '');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: Tone; text: string }>({ tone: 'neutral', text: '' });
  const redirect = redirectAddress();
  if (!auth) return null;
  const apiOrigin = originOf(it.spec.baseUrl);
  const tokenOrigin = originOf(auth.tokenUrl);

  const connect = async () => {
    if (!clientId.trim() || !apiOrigin || !tokenOrigin) return;
    setBusy(true);
    setStatus({ tone: 'neutral', text: 'Waiting for you to finish signing in in the new window.' });
    try {
      // Both prompts start inside the click, before anything else is awaited.
      const origins = [...new Set([apiOrigin, tokenOrigin])];
      const granted = await Promise.all(origins.map((o) => requestHostAccess(o)));
      const refused = origins.filter((_, i) => !granted[i]);
      if (refused.length) {
        setStatus({ tone: 'danger', text: `The browser did not give AutoPilot access to ${refused.join(' and ')}, so signing in cannot finish.` });
        return;
      }
      await approveOrigin(auth.tokenUrl, 'integration');
      await approveOrigin(it.spec.baseUrl, 'integration');
      await authorizeOAuth2(it, clientId);
      setStatus({ tone: 'ok', text: '' });
      toast.show(`Signed in to ${it.spec.name}. Run a test to check it works.`, 'ok');
      onDone();
    } catch (e) {
      setStatus({ tone: 'danger', text: errorMessage(e, 'Signing in did not work.') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-4">
      <div className="max-w-2xl text-[13px] leading-[1.55] text-ink-soft">
        <p>
          To sign in, register AutoPilot as an app in your {it.spec.provider || it.spec.name} developer settings. Use the redirect address below, then paste the client ID they give you.
        </p>
      </div>
      <KeyValue
        items={[
          {
            label: 'Redirect address',
            value: redirect ? <span className="font-mono text-xs break-all select-all">{redirect}</span> : <span className="text-ink-soft">Only available inside the extension.</span>,
          },
          { label: 'Sign-in page', value: <span className="font-mono text-xs break-all">{auth.authorizationUrl}</span> },
          ...(auth.scopes.length ? [{ label: 'Permissions asked for', value: <span className="font-mono text-xs break-all">{auth.scopes.join(' ')}</span> }] : []),
        ]}
      />
      <Field label="Client ID" hint="A client ID is not a secret, but the sign-in tokens it produces are, so they are kept in your vault.">
        <Input value={clientId} onChange={(e) => setClientId(e.target.value)} spellCheck={false} autoComplete="off" className="max-w-md font-mono" />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" icon={LogIn} onClick={connect} loading={busy} disabled={!clientId.trim()}>
          Connect
        </Button>
        {onCancel && (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Keep the current sign-in
          </Button>
        )}
      </div>
      <LiveText tone={status.tone}>{status.text}</LiveText>
    </Card>
  );
}

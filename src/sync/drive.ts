import { audit } from '@/core/audit';
import { kv } from '@/core/kv';
import { approveOrigin, readCapped, safeFetch } from '@/core/net';
import { getSettings, updateSettings } from '@/core/settings';
import { readHeader, vaultStatus } from '@/core/vault';
import { type MergeResult, adoptHeader, exportBundle, mergeBundle, parseBundle } from './bundle';

/**
 * Google Drive sync. The bundle lives in the app's private "appDataFolder"
 * in the user's own Drive: other apps cannot see it and it does not show up
 * among their files. Scope requested: drive.appdata only.
 *
 * Sign-in uses the user's own OAuth client ID through the browser's identity
 * flow, which works the same in Chrome, Edge and Brave. The access token is
 * kept in memory-only session storage and never written to disk or to logs.
 */

const API = 'https://www.googleapis.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const FILE_NAME = 'autopilot-vault.json';
const TOKEN_KEY = 'drive.token';
const REVOKE_ORIGIN = 'https://oauth2.googleapis.com';

interface Token {
  value: string;
  expiresAt: number;
}

export class SyncSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncSetupError';
  }
}

export function redirectUri(): string {
  return chrome.identity.getRedirectURL('drive');
}

async function authorise(interactive: boolean): Promise<string> {
  const cached = await kv('session').get<Token>(TOKEN_KEY);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;
  const { sync } = await getSettings();
  const clientId = sync.googleClientId.trim();
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new SyncSetupError('Add your Google OAuth client ID in Settings first.');
  }
  const state = crypto.randomUUID();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({ client_id: clientId, response_type: 'token', redirect_uri: redirectUri(), scope: SCOPE, state, ...(interactive ? {} : { prompt: 'none' }) }).toString();
  let redirect: string | undefined;
  try {
    redirect = await chrome.identity.launchWebAuthFlow({ url: url.toString(), interactive });
  } catch {
    throw new SyncSetupError(interactive ? 'Google sign-in was cancelled or blocked. Check that the client ID is right and that its redirect address matches the one shown in Settings.' : 'Google needs you to sign in again.');
  }
  const params = new URLSearchParams(new URL(redirect ?? '').hash.slice(1));
  // The state check ties the answer to the request we made.
  if (params.get('state') !== state) throw new SyncSetupError('Google sign-in returned an unexpected answer. Nothing was changed.');
  const value = params.get('access_token');
  if (!value) throw new SyncSetupError(`Google did not grant access${params.get('error') ? ` (${params.get('error')})` : ''}.`);
  await kv('session').set(TOKEN_KEY, { value, expiresAt: Date.now() + Number(params.get('expires_in') ?? 3000) * 1000 } satisfies Token);
  return value;
}

async function drive(token: string, path: string, init: RequestInit = {}, maxBytes?: number): Promise<{ status: number; text: string; headers: Headers }> {
  const res = await safeFetch(`${API}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` } }, { purpose: 'sync', credentialed: true, timeoutMs: 120_000 });
  return { status: res.status, text: await readCapped(res, maxBytes ?? 80 * 1024 * 1024), headers: res.headers };
}

function fail(status: number, what: string): never {
  if (status === 401) throw new SyncSetupError('Google sign-in has expired. Connect again.');
  if (status === 403) throw new SyncSetupError('Google refused access. Make sure the Drive API is enabled for your client ID.');
  if (status === 429 || status >= 500) throw new Error(`Google Drive is busy right now. ${what} will be tried again later.`);
  throw new Error(`${what} failed (Google answered ${status}).`);
}

async function findFile(token: string): Promise<{ id: string; modifiedTime: string } | undefined> {
  const q = encodeURIComponent(`name = '${FILE_NAME}' and trashed = false`);
  const r = await drive(token, `/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,modifiedTime)&pageSize=5&orderBy=modifiedTime desc`, {}, 100_000);
  if (r.status !== 200) fail(r.status, 'Looking for your backup');
  return (JSON.parse(r.text) as { files?: { id: string; modifiedTime: string }[] }).files?.[0];
}

async function upload(token: string, body: string, fileId?: string): Promise<void> {
  const boundary = `autopilot${crypto.randomUUID().replace(/-/g, '')}`;
  const meta = fileId ? {} : { name: FILE_NAME, parents: ['appDataFolder'] };
  const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
  const r = await drive(token, `/upload/drive/v3/files${fileId ? `/${fileId}` : ''}?uploadType=multipart&fields=id`, { method: fileId ? 'PATCH' : 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body: multipart }, 100_000);
  if (r.status !== 200) fail(r.status, 'Saving your backup');
}

/** First connection: must be called from a click so Google's sign-in window can open. */
export async function connectDrive(): Promise<void> {
  await approveOrigin(API, 'sync');
  await approveOrigin(REVOKE_ORIGIN, 'sync');
  await authorise(true);
  await updateSettings((s) => ({ sync: { ...s.sync, enabled: true, lastError: '' } }));
  await audit('sync.connected', 'Google Drive sync connected', 'security');
}

export async function disconnectDrive(): Promise<void> {
  const token = (await kv('session').get<Token>(TOKEN_KEY))?.value;
  await kv('session').remove(TOKEN_KEY);
  await updateSettings((s) => ({ sync: { ...s.sync, enabled: false } }));
  if (token) {
    // Tell Google to invalidate the token rather than just forgetting it here.
    await safeFetch(`${REVOKE_ORIGIN}/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(token)}` }, { purpose: 'sync', credentialed: true, timeoutMs: 15_000 }).catch(() => undefined);
  }
  await audit('sync.disconnected', 'Google Drive sync disconnected', 'security');
}

export interface SyncOutcome extends MergeResult {
  pushed: boolean;
  /** Set on a device with no vault: the backup's header was restored and the user must now unlock. */
  needsUnlock?: boolean;
}

let running: Promise<SyncOutcome> | undefined;

export function syncNow(opts: { interactive?: boolean } = {}): Promise<SyncOutcome> {
  running ??= doSync(!!opts.interactive).finally(() => {
    running = undefined;
  });
  return running;
}

async function doSync(interactive: boolean): Promise<SyncOutcome> {
  const settings = await getSettings();
  try {
    const token = await authorise(interactive);
    const file = await findFile(token);
    const outcome: SyncOutcome = { pulled: 0, kept: 0, deleted: 0, conflicts: 0, pushed: false };

    if (file) {
      const r = await drive(token, `/drive/v3/files/${file.id}?alt=media`);
      if (r.status !== 200) fail(r.status, 'Downloading your backup');
      const bundle = parseBundle(r.text);
      if (!(await readHeader())) {
        await adoptHeader(bundle);
        await updateSettings((s) => ({ sync: { ...s.sync, lastError: '' } }));
        return { ...outcome, needsUnlock: true };
      }
      if ((await vaultStatus()) !== 'unlocked') throw new Error('Unlock your vault to sync.');
      Object.assign(outcome, await mergeBundle(bundle, settings.sync.lastSyncAt));
    } else if ((await vaultStatus()) !== 'unlocked') {
      throw new Error('Unlock your vault to sync.');
    }

    await upload(token, await exportBundle(), file?.id);
    outcome.pushed = true;
    await updateSettings((s) => ({ sync: { ...s.sync, lastSyncAt: Date.now(), lastError: '' } }));
    await audit('sync.done', `Synced with Google Drive (${outcome.pulled} received, ${outcome.conflicts} to review)`);
    return outcome;
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Sync failed.';
    await updateSettings((s) => ({ sync: { ...s.sync, lastError: message.slice(0, 300) } }));
    await audit('sync.failed', 'Google Drive sync failed', 'warn');
    throw e;
  }
}

import { audit } from '@/core/audit';
import { uid } from '@/core/crypto';
import { EgressError, inspectUrl, isOriginApproved, readCapped, safeFetch } from '@/core/net';
import { credentials } from '@/ai/registry';
import { type Integration, decodeSecret, encodeSecret, integrations, refreshOwnerId } from './model';

/**
 * OAuth 2.0 authorization-code sign-in with PKCE (S256) through
 * chrome.identity.launchWebAuthFlow. The access token is stored bound to the
 * API origin; the refresh token is stored separately, bound to the token
 * endpoint's origin, so each secret only ever goes to the one place it
 * belongs. Every chrome.* use is guarded so this module imports in node.
 */

export class OAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthError';
  }
}

function b64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

function identity(): typeof chrome.identity | undefined {
  if (typeof chrome === 'undefined') return undefined;
  const id = (chrome as { identity?: typeof chrome.identity }).identity;
  return typeof id?.launchWebAuthFlow === 'function' && typeof id.getRedirectURL === 'function' ? id : undefined;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  token_type?: unknown;
  error?: unknown;
  error_description?: unknown;
}

function oauthAuth(integration: Integration) {
  const auth = integration.spec.auth;
  if (auth.type !== 'oauth2') throw new OAuthError(`${integration.spec.name} does not use OAuth sign-in.`);
  return auth;
}

async function postToken(tokenUrl: string, form: Record<string, string>, name: string): Promise<TokenResponse> {
  const verdict = inspectUrl(tokenUrl);
  if (!verdict.ok || !verdict.url || verdict.loopback) throw new OAuthError(`The sign-in address for ${name} is not allowed.`);
  if (!(await isOriginApproved(verdict.url.origin))) {
    throw new OAuthError(`Allow ${verdict.url.origin} first: ${name} signs you in through that address.`);
  }
  let res: Response;
  try {
    res = await safeFetch(
      verdict.url.toString(),
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form).toString() },
      { purpose: 'integration', credentialed: true, timeoutMs: 30_000 },
    );
  } catch (e) {
    throw new OAuthError(e instanceof EgressError ? e.message : `Could not reach the ${name} sign-in service.`);
  }
  const text = await readCapped(res, 256 * 1024);
  let body: TokenResponse = {};
  try {
    body = JSON.parse(text) as TokenResponse;
  } catch {
    // Some older servers answer with a form-encoded body.
    body = Object.fromEntries(new URLSearchParams(text)) as TokenResponse;
  }
  if (!res.ok || typeof body.access_token !== 'string') {
    const why = typeof body.error_description === 'string' ? body.error_description : typeof body.error === 'string' ? body.error : `error ${res.status}`;
    await audit('integration.oauth_failed', `Sign-in token request for ${name} failed (${res.status})`, 'warn');
    throw new OAuthError(`${name} did not complete the sign-in (${String(why).slice(0, 160)}). Try signing in again.`);
  }
  return body;
}

async function storeTokens(integration: Integration, body: TokenResponse, clientId: string, tokenUrl: string, keepRefresh?: string): Promise<void> {
  const apiOrigin = new URL(integration.spec.baseUrl).origin;
  const expiresIn = Number(body.expires_in);
  const accessSecret = encodeSecret({
    kind: 'oauth2',
    accessToken: String(body.access_token),
    tokenType: 'Bearer',
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
    clientId,
  });
  const [existing] = await credentials.where('ownerId', integration.id);
  await credentials.put({ id: existing?.id ?? uid(), updatedAt: 0, ownerId: integration.id, origin: apiOrigin, secret: accessSecret, label: `${integration.spec.name} access token` });
  const refresh = typeof body.refresh_token === 'string' ? body.refresh_token : keepRefresh;
  const [oldRefresh] = await credentials.where('ownerId', refreshOwnerId(integration.id));
  if (refresh) {
    await credentials.put({
      id: oldRefresh?.id ?? uid(),
      updatedAt: 0,
      ownerId: refreshOwnerId(integration.id),
      origin: new URL(tokenUrl).origin,
      secret: encodeSecret({ kind: 'oauth2_refresh', refreshToken: refresh, clientId, tokenUrl }),
      label: `${integration.spec.name} refresh token`,
    });
  } else if (oldRefresh) await credentials.remove(oldRefresh.id);
}

/**
 * Run the sign-in flow. Must be started from a user action in an extension
 * page. The token endpoint's origin must already be approved by the user.
 */
export async function authorizeOAuth2(integration: Integration, clientId: string): Promise<void> {
  const auth = oauthAuth(integration);
  const id = identity();
  if (!id) throw new OAuthError('Signing in with OAuth only works inside the AutoPilot extension.');
  const cid = clientId.trim();
  if (!cid) throw new OAuthError(`Enter the client ID you registered with ${integration.spec.name}.`);
  const authUrl = inspectUrl(auth.authorizationUrl);
  if (!authUrl.ok || !authUrl.url || authUrl.loopback || authUrl.url.protocol !== 'https:') throw new OAuthError('The sign-in page address is not a secure public address.');
  const tokenOrigin = new URL(auth.tokenUrl).origin;
  if (!(await isOriginApproved(tokenOrigin))) throw new OAuthError(`Allow ${tokenOrigin} first: ${integration.spec.name} signs you in through that address.`);

  const verifier = randomToken(48);
  const state = randomToken(24);
  const redirectUri = id.getRedirectURL('oauth2');
  const url = new URL(authUrl.url.toString());
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', cid);
  url.searchParams.set('redirect_uri', redirectUri);
  if (auth.scopes.length) url.searchParams.set('scope', auth.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', await pkceChallenge(verifier));
  url.searchParams.set('code_challenge_method', 'S256');

  let responseUrl: string | undefined;
  try {
    responseUrl = await id.launchWebAuthFlow({ url: url.toString(), interactive: true });
  } catch (e) {
    throw new OAuthError(`The sign-in window was closed or failed${e instanceof Error && e.message ? ` (${e.message.slice(0, 120)})` : ''}.`);
  }
  if (!responseUrl || !responseUrl.startsWith(redirectUri)) throw new OAuthError('The sign-in did not return to AutoPilot. Try again.');
  const back = new URL(responseUrl);
  const params = new URLSearchParams(back.search || back.hash.replace(/^#/, ''));
  if (params.get('state') !== state) {
    await audit('integration.oauth_state_mismatch', `Rejected a sign-in response for ${integration.spec.name} with the wrong state`, 'security');
    throw new OAuthError('The sign-in response did not match the request, so it was rejected for your safety. Try again.');
  }
  const err = params.get('error');
  if (err) throw new OAuthError(`${integration.spec.name} refused the sign-in (${(params.get('error_description') ?? err).slice(0, 160)}).`);
  const code = params.get('code');
  if (!code) throw new OAuthError('The sign-in finished without an authorisation code. Try again.');

  const body = await postToken(auth.tokenUrl, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: cid, code_verifier: verifier }, integration.spec.name);
  await storeTokens(integration, body, cid, auth.tokenUrl);
  const latest = await integrations.get(integration.id);
  if (latest) await integrations.put({ ...latest, status: latest.enabled ? 'untested' : 'disabled', spec: { ...latest.spec, auth: { ...auth, clientId: cid } } });
  await audit('integration.oauth_connected', `Signed in to ${integration.spec.name}`, 'security');
}

/**
 * The current access token, refreshed first when it has expired or is about
 * to. Throws a plain-language error when the user needs to sign in again.
 */
export async function ensureAccessToken(integration: Integration): Promise<string> {
  const auth = oauthAuth(integration);
  const [cred] = await credentials.where('ownerId', integration.id);
  if (!cred) throw new OAuthError(`Sign in to ${integration.spec.name} first.`);
  const stored = decodeSecret(cred.secret);
  if (stored.kind === 'token') return stored.value; // a pasted access token
  if (stored.kind !== 'oauth2') throw new OAuthError(`The saved sign-in for ${integration.spec.name} is not usable. Sign in again.`);
  if (!stored.expiresAt || stored.expiresAt - 60_000 > Date.now()) return stored.accessToken;

  const [refreshCred] = await credentials.where('ownerId', refreshOwnerId(integration.id));
  const refresh = refreshCred ? decodeSecret(refreshCred.secret) : undefined;
  if (!refreshCred || refresh?.kind !== 'oauth2_refresh') throw new OAuthError(`Your sign-in to ${integration.spec.name} has expired. Sign in again.`);
  if (refresh.tokenUrl !== auth.tokenUrl || refreshCred.origin !== new URL(auth.tokenUrl).origin) {
    await audit('integration.oauth_origin_mismatch', `Refused to send the ${integration.spec.name} refresh token to a changed address`, 'security');
    throw new OAuthError(`The sign-in address for ${integration.spec.name} changed. Sign in again.`);
  }
  const body = await postToken(auth.tokenUrl, { grant_type: 'refresh_token', refresh_token: refresh.refreshToken, client_id: refresh.clientId }, integration.spec.name);
  await storeTokens(integration, body, refresh.clientId, auth.tokenUrl, refresh.refreshToken);
  await audit('integration.oauth_refreshed', `Renewed the sign-in for ${integration.spec.name}`);
  return String(body.access_token);
}

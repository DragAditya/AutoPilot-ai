import {
  PBKDF2_ITERATIONS,
  type Sealed,
  deriveKekFromPassphrase,
  deriveKekFromRecovery,
  exportDek,
  formatRecoveryKey,
  fromB64,
  generateDek,
  importDek,
  open,
  parseRecoveryKey,
  randomBytes,
  seal,
  toB64,
} from './crypto';
import { db } from './db';
import { kv } from './kv';
import { audit } from './audit';

/**
 * The vault owns the data-encryption key (DEK).
 *
 * Locked: only the wrapped DEK is on disk. Unlocked: the raw DEK is held in
 * memory and mirrored to chrome.storage.session (memory-only, trusted
 * extension contexts only) so the service worker can be suspended and woken
 * without losing access. Closing the browser locks the vault.
 */

export interface VaultHeader {
  version: 1;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  /** DEK wrapped by the passphrase-derived key. */
  pass: { iv: string; ct: string };
  /** DEK wrapped by the recovery-key-derived key. */
  recovery: { salt: string; iv: string; ct: string };
  createdAt: number;
  updatedAt: number;
}

export type VaultStatus = 'uninitialised' | 'locked' | 'unlocked';

export class VaultLockedError extends Error {
  constructor() {
    super('Your vault is locked. Unlock it to continue.');
    this.name = 'VaultLockedError';
  }
}

export class UnlockThrottledError extends Error {
  constructor(public retryAt: number) {
    super(`Too many wrong attempts. Try again in ${Math.ceil((retryAt - Date.now()) / 1000)} seconds.`);
    this.name = 'UnlockThrottledError';
  }
}

const HEADER_KEY = 'vault';
const THROTTLE_KEY = 'vault.throttle';
const SESSION_KEY = 'vault.dek';
const WRAP_AAD = 'autopilot/dek/v1';
export const MIN_PASSPHRASE_LENGTH = 10;

let memoryKey: CryptoKey | undefined;
const listeners = new Set<(s: VaultStatus) => void>();
let sessionHooked = false;

function hookSession(): void {
  if (sessionHooked) return;
  sessionHooked = true;
  // Another context (popup, side panel, worker) locked or unlocked the vault.
  kv('session').onChange((key, value) => {
    if (key !== SESSION_KEY) return;
    if (value === undefined) memoryKey = undefined;
    void vaultStatus().then((s) => listeners.forEach((l) => l(s)));
  });
}

export function onVaultChange(cb: (s: VaultStatus) => void): () => void {
  hookSession();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

async function notify(): Promise<void> {
  const s = await vaultStatus();
  listeners.forEach((l) => l(s));
}

export async function readHeader(): Promise<VaultHeader | undefined> {
  return (await db().meta.get(HEADER_KEY))?.value as VaultHeader | undefined;
}

export async function writeHeader(header: VaultHeader): Promise<void> {
  await db().meta.put({ key: HEADER_KEY, value: header });
}

function sealedToJson(s: Sealed) {
  return { iv: toB64(s.iv), ct: toB64(s.ct) };
}
function sealedFromJson(s: { iv: string; ct: string }): Sealed {
  return { iv: fromB64(s.iv), ct: fromB64(s.ct) };
}

export function checkPassphrase(passphrase: string): string | null {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) return `Use at least ${MIN_PASSPHRASE_LENGTH} characters.`;
  if (new Set(passphrase).size < 5) return 'That is too repetitive. Mix in more different characters.';
  return null;
}

async function setUnlocked(dek: CryptoKey): Promise<void> {
  memoryKey = dek;
  await kv('session').set(SESSION_KEY, toB64(await exportDek(dek)));
  await notify();
}

export async function vaultStatus(): Promise<VaultStatus> {
  if (memoryKey) return 'unlocked';
  const header = await readHeader();
  if (!header) return 'uninitialised';
  return (await kv('session').get<string>(SESSION_KEY)) ? 'unlocked' : 'locked';
}

/** The DEK, or throws VaultLockedError. Every encrypted read/write calls this. */
export async function requireKey(): Promise<CryptoKey> {
  if (memoryKey) return memoryKey;
  const raw = await kv('session').get<string>(SESSION_KEY);
  if (!raw) throw new VaultLockedError();
  memoryKey = await importDek(fromB64(raw));
  return memoryKey;
}

export async function createVault(
  passphrase: string,
  iterations = PBKDF2_ITERATIONS,
): Promise<{ recoveryKey: string }> {
  if (await readHeader()) throw new Error('A vault already exists on this device.');
  const problem = checkPassphrase(passphrase);
  if (problem) throw new Error(problem);

  const dek = await generateDek();
  const rawDek = await exportDek(dek);
  const salt = randomBytes(16);
  const kek = await deriveKekFromPassphrase(passphrase, salt, iterations);
  const recoveryBytes = randomBytes(32);
  const recoverySalt = randomBytes(16);
  const recoveryKek = await deriveKekFromRecovery(recoveryBytes, recoverySalt);
  const now = Date.now();

  await writeHeader({
    version: 1,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: toB64(salt) },
    pass: sealedToJson(await seal(kek, rawDek, WRAP_AAD)),
    recovery: { salt: toB64(recoverySalt), ...sealedToJson(await seal(recoveryKek, rawDek, WRAP_AAD)) },
    createdAt: now,
    updatedAt: now,
  });
  await setUnlocked(dek);
  await audit('vault.created', 'Vault created on this device', 'security');
  return { recoveryKey: formatRecoveryKey(recoveryBytes) };
}

interface Throttle {
  failures: number;
  retryAt: number;
}

async function checkThrottle(): Promise<Throttle> {
  const t = ((await db().meta.get(THROTTLE_KEY))?.value as Throttle | undefined) ?? { failures: 0, retryAt: 0 };
  if (t.retryAt > Date.now()) throw new UnlockThrottledError(t.retryAt);
  return t;
}

async function recordFailure(t: Throttle, how: string): Promise<void> {
  const failures = t.failures + 1;
  // Free tries first, then 2s, 4s, 8s ... capped at five minutes.
  const delay = failures < 4 ? 0 : Math.min(300_000, 2000 * 2 ** (failures - 4));
  await db().meta.put({ key: THROTTLE_KEY, value: { failures, retryAt: Date.now() + delay } });
  await audit('vault.unlock_failed', `Wrong ${how} (attempt ${failures})`, 'security');
}

async function clearThrottle(): Promise<void> {
  await db().meta.delete(THROTTLE_KEY);
}

export async function unlock(passphrase: string): Promise<void> {
  const header = await readHeader();
  if (!header) throw new Error('There is no vault on this device yet.');
  const throttle = await checkThrottle();
  const kek = await deriveKekFromPassphrase(passphrase, fromB64(header.kdf.salt), header.kdf.iterations);
  let raw: Uint8Array;
  try {
    raw = await open(kek, sealedFromJson(header.pass), WRAP_AAD);
  } catch {
    await recordFailure(throttle, 'passphrase');
    throw new Error('That passphrase is not right.');
  }
  await clearThrottle();
  await setUnlocked(await importDek(raw));
  await audit('vault.unlocked', 'Vault unlocked', 'security');
}

/** Forgotten passphrase: unwrap with the recovery key and set a new passphrase. */
export async function recoverWithKey(recoveryKey: string, newPassphrase: string): Promise<void> {
  const header = await readHeader();
  if (!header) throw new Error('There is no vault on this device yet.');
  const problem = checkPassphrase(newPassphrase);
  if (problem) throw new Error(problem);
  const throttle = await checkThrottle();
  let raw: Uint8Array;
  try {
    const kek = await deriveKekFromRecovery(parseRecoveryKey(recoveryKey), fromB64(header.recovery.salt));
    raw = await open(kek, sealedFromJson(header.recovery), WRAP_AAD);
  } catch {
    await recordFailure(throttle, 'recovery key');
    throw new Error('That recovery key is not right.');
  }
  await clearThrottle();
  await rewrapPassphrase(header, raw, newPassphrase);
  await setUnlocked(await importDek(raw));
  await audit('vault.recovered', 'Vault recovered with the recovery key; passphrase replaced', 'security');
}

async function rewrapPassphrase(header: VaultHeader, rawDek: Uint8Array, passphrase: string): Promise<void> {
  const salt = randomBytes(16);
  const kek = await deriveKekFromPassphrase(passphrase, salt, header.kdf.iterations);
  await writeHeader({
    ...header,
    kdf: { ...header.kdf, salt: toB64(salt) },
    pass: sealedToJson(await seal(kek, rawDek, WRAP_AAD)),
    updatedAt: Date.now(),
  });
}

export async function changePassphrase(current: string, next: string): Promise<void> {
  const header = await readHeader();
  if (!header) throw new Error('There is no vault on this device yet.');
  const problem = checkPassphrase(next);
  if (problem) throw new Error(problem);
  const throttle = await checkThrottle();
  let raw: Uint8Array;
  try {
    const kek = await deriveKekFromPassphrase(current, fromB64(header.kdf.salt), header.kdf.iterations);
    raw = await open(kek, sealedFromJson(header.pass), WRAP_AAD);
  } catch {
    await recordFailure(throttle, 'passphrase');
    throw new Error('Your current passphrase is not right.');
  }
  await clearThrottle();
  await rewrapPassphrase(header, raw, next);
  // Every other open context drops its copy of the key and must unlock again.
  await lock();
  await audit('vault.passphrase_changed', 'Passphrase changed; all sessions locked', 'security');
}

/** Issue a new recovery key. The old one stops working. */
export async function rotateRecoveryKey(): Promise<{ recoveryKey: string }> {
  const header = await readHeader();
  if (!header) throw new Error('There is no vault on this device yet.');
  const rawDek = await exportDek(await requireKey());
  const recoveryBytes = randomBytes(32);
  const recoverySalt = randomBytes(16);
  const kek = await deriveKekFromRecovery(recoveryBytes, recoverySalt);
  await writeHeader({
    ...header,
    recovery: { salt: toB64(recoverySalt), ...sealedToJson(await seal(kek, rawDek, WRAP_AAD)) },
    updatedAt: Date.now(),
  });
  await audit('vault.recovery_rotated', 'New recovery key issued', 'security');
  return { recoveryKey: formatRecoveryKey(recoveryBytes) };
}

export async function lock(): Promise<void> {
  memoryKey = undefined;
  await kv('session').remove(SESSION_KEY);
  await notify();
}

/** Test helper. */
export function forgetKeyInMemory(): void {
  memoryKey = undefined;
}

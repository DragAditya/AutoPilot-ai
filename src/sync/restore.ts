import { db } from '@/core/db';
import { updateSettings } from '@/core/settings';
import { lock, vaultStatus } from '@/core/vault';
import { type MergeResult, adoptHeader, mergeBundle, parseBundle } from './bundle';

/**
 * Setting up a second device from a backup file.
 *
 * Step 1 (before any vault exists): take the backup's header so this device
 * can be unlocked with the same passphrase or recovery key, and park the
 * still-encrypted backup. Step 2 (right after the first unlock): merge it.
 * The backup stays ciphertext the whole time it waits.
 */
const PENDING = 'pendingRestore';

export async function beginRestore(fileText: string): Promise<void> {
  const bundle = parseBundle(fileText);
  await adoptHeader(bundle);
  await db().meta.put({ key: PENDING, value: fileText });
  await lock(); // tells every open page that a vault now exists and needs unlocking
}

export async function finishPendingRestore(): Promise<MergeResult | null> {
  const text = (await db().meta.get(PENDING))?.value as string | undefined;
  if (!text || (await vaultStatus()) !== 'unlocked') return null;
  const result = await mergeBundle(parseBundle(text), 0);
  await db().meta.delete(PENDING);
  await updateSettings({ onboarded: true });
  return result;
}

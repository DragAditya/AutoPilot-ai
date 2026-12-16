import { describe, expect, it } from 'vitest';
import { AutoPilotDB, db, setDb } from '@/core/db';
import { resetKvForTests } from '@/core/kv';
import { Store } from '@/core/store';
import { createVault, forgetKeyInMemory, lock, unlock, recoverWithKey } from '@/core/vault';
import { DifferentVaultError, adoptHeader, exportBundle, mergeBundle, parseBundle } from '@/sync/bundle';

interface F { id: string; updatedAt: number; category: string; key: string; status: string; value: string }
const store = () => new Store<F>('facts', ['category', 'key', 'status']);
const PASS = 'correct horse battery';

async function freshDevice(name: string) {
  const d = new AutoPilotDB(name);
  setDb(d);
  resetKvForTests();
  forgetKeyInMemory();
  return d;
}

describe('backup bundle', () => {
  it('contains no readable personal data', async () => {
    await createVault(PASS, 1000);
    await store().put({ id: 'f1', updatedAt: 0, category: 'identity', key: 'passport_number', status: 'active', value: 'K1234567' });
    const text = await exportBundle();
    expect(text).not.toContain('K1234567');
    expect(text).not.toContain('passport_number');
    expect(text).not.toContain('identity');
    expect(text).not.toContain(PASS);
  });

  it('restores on a new device with the passphrase, and with the recovery key', async () => {
    const { recoveryKey } = await createVault(PASS, 1000);
    await store().put({ id: 'f1', updatedAt: 0, category: 'contact', key: 'email', status: 'active', value: 'a@example.com' });
    const bundle = parseBundle(await exportBundle());

    await freshDevice(`dev-b-${Date.now()}`);
    await adoptHeader(bundle);
    await unlock(PASS);
    const res = await mergeBundle(bundle, 0);
    expect(res.pulled).toBe(1);
    expect((await store().get('f1'))?.value).toBe('a@example.com');

    await freshDevice(`dev-c-${Date.now()}`);
    await adoptHeader(bundle);
    await recoverWithKey(recoveryKey, 'a brand new passphrase');
    await mergeBundle(bundle, 0);
    expect((await store().get('f1'))?.value).toBe('a@example.com');
  });

  it('refuses a backup from a different vault', async () => {
    await createVault(PASS, 1000);
    const other = parseBundle(await exportBundle());
    await freshDevice(`dev-x-${Date.now()}`);
    await new Promise((r) => setTimeout(r, 5));
    await createVault('another passphrase 1', 1000);
    await expect(mergeBundle(other, 0)).rejects.toBeInstanceOf(DifferentVaultError);
  });

  it('newer edits win, deletions travel, and double edits are kept as conflicts', async () => {
    await createVault(PASS, 1000);
    const s = store();
    await s.put({ id: 'keep', updatedAt: 0, category: 'c', key: 'k1', status: 'active', value: 'same' });
    await s.put({ id: 'edit', updatedAt: 0, category: 'c', key: 'k2', status: 'active', value: 'original' });
    await s.put({ id: 'gone', updatedAt: 0, category: 'c', key: 'k3', status: 'active', value: 'delete me' });
    const base = parseBundle(await exportBundle());
    const syncedAt = Date.now();
    const dbA = db();

    // Device B: restore, then edit one fact and delete another.
    const dbB = await freshDevice(`dev-b2-${Date.now()}`);
    await adoptHeader(base);
    await unlock(PASS);
    await mergeBundle(base, 0);
    await new Promise((r) => setTimeout(r, 5));
    const sb = store();
    await sb.put({ ...(await sb.get('edit'))!, value: 'edited on B' });
    await sb.remove('gone');
    const fromB = parseBundle(await exportBundle());

    // Device A: edit the same fact a moment later, then merge B's bundle.
    setDb(dbA);
    resetKvForTests();
    forgetKeyInMemory();
    await unlock(PASS);
    const sa = store();
    await new Promise((r) => setTimeout(r, 5));
    await sa.put({ ...(await sa.get('edit'))!, value: 'edited on A' });
    const res = await mergeBundle(fromB, syncedAt);

    expect(res.deleted).toBe(1);
    expect(await sa.get('gone')).toBeUndefined();
    expect((await sa.get('edit'))?.value).toBe('edited on A');
    expect(res.conflicts).toBe(1);
    const all = await sa.list();
    expect(all.find((f) => f.status === 'conflict')?.value).toBe('edited on B');
    expect((await sa.get('keep'))?.value).toBe('same');
    void dbB;
  });

  it('rejects files that are not backups', () => {
    expect(() => parseBundle('hello')).toThrow(/not an AutoPilot backup/);
    expect(() => parseBundle('{"format":"other"}')).toThrow(/not an AutoPilot backup/);
  });

  it('cannot be exported while locked', async () => {
    await createVault(PASS, 1000);
    await lock();
    await expect(exportBundle()).rejects.toThrow(/locked/i);
  });
});

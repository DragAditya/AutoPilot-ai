import { describe, expect, it } from 'vitest';
import { formatRecoveryKey, parseRecoveryKey, randomBytes } from '@/core/crypto';
import { db } from '@/core/db';
import { Store } from '@/core/store';
import {
  VaultLockedError,
  changePassphrase,
  createVault,
  lock,
  recoverWithKey,
  rotateRecoveryKey,
  unlock,
  vaultStatus,
} from '@/core/vault';
import { readAudit, redact } from '@/core/audit';

const FAST = 1000; // PBKDF2 iterations for tests only
interface Note { id: string; updatedAt: number; category: string; body: string }

describe('vault', () => {
  it('round-trips recovery keys', () => {
    const bytes = randomBytes(32);
    expect(parseRecoveryKey(formatRecoveryKey(bytes))).toEqual(bytes);
    expect(() => parseRecoveryKey('ABCD-EFGH')).toThrow();
  });

  it('creates, locks and unlocks', async () => {
    expect(await vaultStatus()).toBe('uninitialised');
    await createVault('correct horse battery', FAST);
    expect(await vaultStatus()).toBe('unlocked');
    await lock();
    expect(await vaultStatus()).toBe('locked');
    await expect(unlock('wrong passphrase!!')).rejects.toThrow(/not right/);
    await unlock('correct horse battery');
    expect(await vaultStatus()).toBe('unlocked');
  });

  it('rejects weak passphrases', async () => {
    await expect(createVault('short', FAST)).rejects.toThrow(/at least/);
    await expect(createVault('aaaaaaaaaaaaaa', FAST)).rejects.toThrow(/repetitive/);
  });

  it('stores only ciphertext and refuses reads while locked', async () => {
    await createVault('correct horse battery', FAST);
    const notes = new Store<Note>('facts', ['category']);
    await notes.put({ id: 'n1', updatedAt: 0, category: 'identity', body: 'passport K1234567' });
    const raw = await db().rows('facts').get('n1');
    expect(raw?.category).toBe('identity');
    expect(JSON.stringify(raw)).not.toContain('K1234567');
    expect(new TextDecoder().decode(raw!.enc.ct)).not.toContain('K1234567');
    await lock();
    notes.forget();
    await expect(notes.get('n1')).rejects.toBeInstanceOf(VaultLockedError);
    await unlock('correct horse battery');
    expect((await notes.get('n1'))?.body).toBe('passport K1234567');
  });

  it('binds ciphertext to its row so records cannot be swapped', async () => {
    await createVault('correct horse battery', FAST);
    const notes = new Store<Note>('facts', ['category']);
    await notes.put({ id: 'a', updatedAt: 0, category: 'x', body: 'A' });
    await notes.put({ id: 'b', updatedAt: 0, category: 'x', body: 'B' });
    const a = await db().rows('facts').get('a');
    await db().rows('facts').put({ ...a!, id: 'b' });
    notes.forget();
    await expect(notes.get('b')).rejects.toThrow();
  });

  it('recovers with the recovery key and keeps the data', async () => {
    const { recoveryKey } = await createVault('correct horse battery', FAST);
    const notes = new Store<Note>('facts', ['category']);
    await notes.put({ id: 'n1', updatedAt: 0, category: 'x', body: 'keep me' });
    await lock();
    notes.forget();
    await expect(recoverWithKey('0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000', 'brand new passphrase')).rejects.toThrow();
    await recoverWithKey(recoveryKey, 'brand new passphrase');
    expect((await notes.get('n1'))?.body).toBe('keep me');
    await lock();
    await expect(unlock('correct horse battery')).rejects.toThrow();
    await unlock('brand new passphrase');
  });

  it('changing the passphrase locks every session and the old one stops working', async () => {
    await createVault('correct horse battery', FAST);
    await changePassphrase('correct horse battery', 'another good phrase');
    expect(await vaultStatus()).toBe('locked');
    await expect(unlock('correct horse battery')).rejects.toThrow();
    await unlock('another good phrase');
  });

  it('rotating the recovery key retires the old one', async () => {
    const first = await createVault('correct horse battery', FAST);
    const second = await rotateRecoveryKey();
    await lock();
    await expect(recoverWithKey(first.recoveryKey, 'brand new passphrase')).rejects.toThrow();
    await recoverWithKey(second.recoveryKey, 'brand new passphrase');
  });

  it('slows down repeated wrong guesses and logs them', async () => {
    await createVault('correct horse battery', FAST);
    await lock();
    for (let i = 0; i < 4; i++) await expect(unlock('nope nope nope')).rejects.toThrow(/not right/);
    await expect(unlock('correct horse battery')).rejects.toThrow(/Too many/);
    const log = await readAudit(50, 'vault.unlock_failed');
    expect(log.length).toBe(4);
  });

  it('redacts secrets from log lines', () => {
    expect(redact('key sk-abcdefghijklmnopqrstuvwxyz used')).toBe('key [redacted] used');
    expect(redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toContain('[redacted]');
  });
});

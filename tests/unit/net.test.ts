import { describe, expect, it } from 'vitest';
import { approveOrigin, inspectUrl, safeFetch } from '@/core/net';

describe('egress gate', () => {
  const refused = [
    'http://example.com/',
    'ftp://example.com/',
    'file:///etc/passwd',
    'https://user:pass@example.com/',
    'https://10.0.0.5/',
    'https://192.168.1.1/admin',
    'https://172.20.0.1/',
    'https://169.254.169.254/latest/meta-data/',
    'https://2130706433/',
    'https://0x7f.0.0.1/',
    'https://0177.0.0.1/',
    'https://[::1]:8080/',
    'https://[fd00::1]/',
    'https://[fe80::1]/',
    'https://[::ffff:10.0.0.1]/',
    'https://router.local/',
    'https://db.internal/',
    'https://intranet/',
    'https://metadata.google.internal/',
    'javascript:alert(1)',
    'not a url',
  ];
  // Loopback addresses come back flagged, and are only usable after an explicit
  // "this is a local endpoint" confirmation. Everything else is refused outright.
  const usableWithoutOptIn = (u: string) => {
    const v = inspectUrl(u);
    return v.ok && !v.loopback;
  };
  for (const u of refused) it(`refuses ${u}`, () => expect(usableWithoutOptIn(u)).toBe(false));

  it('allows ordinary https and explicit loopback http', () => {
    expect(inspectUrl('https://api.deepseek.com/v1/models').ok).toBe(true);
    expect(inspectUrl('http://localhost:11434/v1').loopback).toBe(true);
    expect(inspectUrl('http://127.0.0.1:11434/v1').loopback).toBe(true);
  });

  it('refuses origins the user has not approved', async () => {
    await expect(safeFetch('https://api.example.com/x', {}, { purpose: 'integration' })).rejects.toMatchObject({ code: 'not_approved' });
  });

  it('needs explicit confirmation for local endpoints', async () => {
    await expect(approveOrigin('http://localhost:11434', 'provider')).rejects.toThrow(/local endpoint/);
    expect(await approveOrigin('http://localhost:11434/v1', 'provider', { local: true })).toBe('http://localhost:11434');
  });

  it('never approves a private address', async () => {
    await expect(approveOrigin('https://192.168.0.10/api', 'integration')).rejects.toThrow(/private network/);
  });
});

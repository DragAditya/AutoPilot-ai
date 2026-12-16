import { describe, expect, it } from 'vitest';
import { decide, strictestClickKind } from '@/agent/policy';
import { settingsSchema, type Settings } from '@/core/settings';

const base = (patch: Partial<Settings> = {}): Settings => settingsSchema.parse(patch);
const ctx = (s: Settings, extra = {}) => ({ settings: s, userInitiated: false, ...extra });
const site = 'https://jobs.example.com';

describe('policy', () => {
  it('always asks before submitting, paying, consenting or deleting, at every automation level', () => {
    for (const autonomy of ['ask', 'assist', 'auto'] as const) {
      const s = base({ autonomy, trustedSites: ['example.com'] });
      for (const clickKind of ['submit', 'payment', 'consent', 'destructive'] as const) {
        const d = decide({ kind: 'click', origin: site, clickKind, label: 'x' }, ctx(s, { userInitiated: true }));
        expect(d.effect, `${autonomy}/${clickKind}`).toBe('ask');
      }
    }
  });

  it('lets ordinary clicks through unless the user wants to approve everything', () => {
    expect(decide({ kind: 'click', origin: site, clickKind: 'next', label: 'Next' }, ctx(base())).effect).toBe('allow');
    expect(decide({ kind: 'click', origin: site, clickKind: 'next', label: 'Next' }, ctx(base({ autonomy: 'ask' }))).effect).toBe('ask');
  });

  it('fills when the user asked, asks when they did not', () => {
    const req = { kind: 'fill', origin: site, fields: 6, sensitiveFields: 0 } as const;
    expect(decide(req, ctx(base(), { userInitiated: true })).effect).toBe('allow');
    expect(decide(req, ctx(base())).effect).toBe('ask');
  });

  it('auto mode only fills unprompted on trusted sites', () => {
    const req = { kind: 'fill', origin: site, fields: 6, sensitiveFields: 0 } as const;
    expect(decide(req, ctx(base({ autonomy: 'auto' }))).effect).toBe('ask');
    expect(decide(req, ctx(base({ autonomy: 'auto', trustedSites: ['example.com'] }))).effect).toBe('allow');
    expect(decide({ ...req, origin: 'https://evilexample.com' }, ctx(base({ autonomy: 'auto', trustedSites: ['example.com'] }))).effect).toBe('ask');
  });

  it('always asks before typing sensitive details, even when the user started the fill', () => {
    const d = decide({ kind: 'fill', origin: site, fields: 6, sensitiveFields: 1 }, ctx(base({ autonomy: 'auto', trustedSites: ['example.com'] }), { userInitiated: true }));
    expect(d).toMatchObject({ effect: 'ask', severity: 'high' });
  });

  it('asks before typing personal data into a site the task did not start on', () => {
    const d = decide({ kind: 'fill', origin: 'https://other.example.net', fields: 2, sensitiveFields: 0 }, ctx(base(), { userInitiated: true, taskOrigin: site }));
    expect(d).toMatchObject({ effect: 'ask', severity: 'high' });
  });

  it('refuses blocked sites, and everything with side effects when paused or off', () => {
    expect(decide({ kind: 'fill', origin: site, fields: 1, sensitiveFields: 0 }, ctx(base({ blockedSites: ['example.com'] }), { userInitiated: true })).effect).toBe('deny');
    expect(decide({ kind: 'click', origin: site, clickKind: 'next', label: 'Next' }, ctx(base({ paused: true }))).effect).toBe('deny');
    expect(decide({ kind: 'api_call', integration: 'x', safe: true, origin: site }, ctx(base({ enabled: false }))).effect).toBe('deny');
    expect(decide({ kind: 'read_page', origin: site }, ctx(base({ enabled: false }))).effect).toBe('deny');
  });

  it('asks before any upload and before API calls that change things', () => {
    expect(decide({ kind: 'upload', origin: site, docName: 'cv.pdf', docSensitivity: 'personal' }, ctx(base({ autonomy: 'auto' }), { userInitiated: true })).effect).toBe('ask');
    expect(decide({ kind: 'upload', origin: site, docName: 'passport.pdf', docSensitivity: 'sensitive' }, ctx(base(), { userInitiated: true }))).toMatchObject({ severity: 'high' });
    expect(decide({ kind: 'api_call', integration: 'CRM', safe: false, origin: site }, ctx(base(), { userInitiated: true })).effect).toBe('ask');
    expect(decide({ kind: 'api_call', integration: 'Weather', safe: true, origin: site }, ctx(base())).effect).toBe('allow');
  });

  it('asks before deleting memory and before opening another site', () => {
    expect(decide({ kind: 'forget', scope: 'fact' }, ctx(base(), { userInitiated: true })).effect).toBe('ask');
    expect(decide({ kind: 'forget', scope: 'everything' }, ctx(base(), { userInitiated: true }))).toMatchObject({ severity: 'high' });
    expect(decide({ kind: 'navigate', from: `${site}/a`, to: `${site}/b` }, ctx(base())).effect).toBe('allow');
    expect(decide({ kind: 'navigate', from: `${site}/a`, to: 'https://elsewhere.example.org/' }, ctx(base())).effect).toBe('ask');
    expect(decide({ kind: 'navigate', to: 'javascript:alert(1)' }, ctx(base())).effect).toBe('deny');
    expect(decide({ kind: 'navigate', to: 'file:///etc/passwd' }, ctx(base())).effect).toBe('deny');
  });

  it('never lets a page describe a consequential button as harmless', () => {
    expect(strictestClickKind('button', 'Pay now')).toBe('payment');
    expect(strictestClickKind('next', 'Submit application')).toBe('submit');
    expect(strictestClickKind('link', 'I agree to the terms')).toBe('consent');
    expect(strictestClickKind('button', 'Delete my account')).toBe('destructive');
    expect(strictestClickKind('payment', 'Next')).toBe('payment');
    expect(strictestClickKind('next', 'Continue')).toBe('next');
  });
});

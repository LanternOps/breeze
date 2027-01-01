// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  forgetPlace,
  readDestination,
  readPlaceSuffix,
  rememberPlace,
  safeNextPath
} from './nextPath';
import { PORTAL_ACCOUNT_DISABLED_PAGE } from './accountStatus';
import { PORTAL_PROTECTED_PREFIXES } from './protectedPaths';

describe('safeNextPath', () => {
  it.each([
    ['/invoices', '/invoices'],
    ['/invoices/abc-123', '/invoices/abc-123'],
    ['/quotes/abc-123', '/quotes/abc-123'],
    ['/tickets/9', '/tickets/9'],
    ['/profile', '/profile'],
    ['/approvals', '/approvals'],
    ['/approvals#3f2a', '/approvals#3f2a'],
    ['/invoices/abc?paid=1', '/invoices/abc?paid=1'],
  ])('accepts in-app route %j', (input, expected) => {
    expect(safeNextPath(input)).toBe(expected);
  });

  it('decodes a percent-encoded value once', () => {
    expect(safeNextPath('%2Finvoices%2Fabc')).toBe('/invoices/abc');
  });

  // Open-redirect is the whole reason this helper exists.
  it.each([
    'https://evil.test/x',
    'http://evil.test',
    '//evil.test',
    '/\\evil.test',
    'javascript:alert(1)',
    'mailto:a@b.test',
    '/invoices\\@evil.test',
    '/ /invoices',
    '/\u0009/invoices',
  ])('rejects off-origin or malformed %j', (input) => {
    expect(safeNextPath(input)).toBeNull();
  });

  it.each(['/', '/login', '/admin', '/quotesfoo', '/invoices/../../etc'])(
    'rejects path outside the allowlist %j',
    (input) => {
      expect(safeNextPath(input)).toBeNull();
    }
  );

  it.each([null, undefined, '', '   '])('rejects empty %j', (input) => {
    expect(safeNextPath(input as string)).toBeNull();
  });

  it('rejects a malformed percent-escape rather than throwing', () => {
    expect(safeNextPath('/invoices/%E0%A4%A')).toBeNull();
  });

  it.each([
    '/dashboard',
    '/security/devices?page=2',
    '/backups/devices',
    '/reports',
  ])('accepts the protected portal path %s', (path) => {
    expect(safeNextPath(path)).toBe(path);
  });
});

describe('safeNextPath: one list with the signed-in pages', () => {
  const landingAreas = PORTAL_PROTECTED_PREFIXES.filter((prefix) => prefix !== PORTAL_ACCOUNT_DISABLED_PAGE);

  it.each(landingAreas)('accepts %s and a page below it, and not a longer name', (prefix) => {
    expect(safeNextPath(prefix)).toBe(prefix);
    expect(safeNextPath(`${prefix}/abc`)).toBe(`${prefix}/abc`);
    expect(safeNextPath(`${prefix}foo`)).toBeNull();
  });

  // It says "your access is off", which is wrong for anyone who just signed in.
  it('never sends anyone to the account-disabled page', () => {
    expect(safeNextPath(PORTAL_ACCOUNT_DISABLED_PAGE)).toBeNull();
    expect(safeNextPath(`${PORTAL_ACCOUNT_DISABLED_PAGE}/x`)).toBeNull();
  });
});

describe('the place on a sign-in page', () => {
  const at = (url: string) => window.history.replaceState({}, '', url);

  beforeEach(() => {
    sessionStorage.clear();
    at('/login');
  });
  afterEach(() => at('/login'));

  it('joins next with what stands after # on the sign-in page', () => {
    at('/login?next=%2Fapprovals#req-1');
    expect(readDestination()).toBe('/approvals#req-1');
    expect(readPlaceSuffix()).toBe('?next=%2Fapprovals#req-1');
  });

  it('keeps a # that is already part of next', () => {
    at('/login?next=%2Fapprovals%23req-1#other');
    expect(readDestination()).toBe('/approvals#req-1');
    expect(readPlaceSuffix()).toBe('?next=%2Fapprovals#req-1');
  });

  it('carries nothing without a usable next, whatever stands after #', () => {
    for (const url of ['/login', '/login#req-1', '/login#/invoices', '/login?next=%2Fadmin#req-1']) {
      at(url);
      expect(readDestination(), url).toBeNull();
      expect(readPlaceSuffix(), url).toBe('');
    }
  });

  it.each([
    'https://evil.example.com/invoices',
    '//evil.example.com/invoices',
    '/\\evil.example.com',
    '/invoices\\@evil.example.com',
    '%2F%2Fevil.example.com',
    '%2F%5Cevil.example.com',
    'https%3A%2F%2Fevil.example.com',
    'javascript:alert(1)',
    '/invoices/%2e%2e/admin',
    '/invoices%0d%0aSet-Cookie:x',
    '/\t/evil.example.com',
    '/invoices/%E0%A4%A'
  ])('drops next=%j, also with a harmless #', (next) => {
    at(`/login?next=${encodeURIComponent(next)}#req-1`);
    expect(readDestination()).toBeNull();
    expect(readPlaceSuffix()).toBe('');
  });

  it.each(['#//evil.example.com', '#https://evil.example.com', '#@evil.example.com', '#/../../admin', '#?next=//evil.example.com'])(
    'carries %s along only as the part after #, never as an address',
    (hash) => {
      at(`/login?next=%2Fapprovals${hash}`);
      const target = new URL(readDestination()!, 'https://portal.example.com');
      expect(target.origin).toBe('https://portal.example.com');
      expect(target.pathname).toBe('/approvals');
      expect(target.search).toBe('');
    }
  );

  it.each(['#a%5Cb', '#a%0d%0ab', '#a%00b', '#a%20b', '#%E0%A4%A'])(
    'drops %s but keeps the page',
    (hash) => {
      at(`/login?next=%2Fapprovals${hash}`);
      expect(readDestination()).toBe('/approvals');
      expect(readPlaceSuffix()).toBe('?next=%2Fapprovals');
    }
  );

  it('loses nothing on the way through several pages', () => {
    at('/login?next=%2Ftickets%3Fq%3D100%2525#row-1');
    const first = readDestination();
    expect(first).toBe('/tickets?q=100%#row-1');
    for (const page of ['/forgot-password', '/login', '/request-access', '/login']) at(page + readPlaceSuffix());
    expect(readDestination()).toBe(first);
  });

  it('a remembered place serves a page that asks for it, until it is forgotten', () => {
    at('/forgot-password?next=%2Fapprovals#req-1');
    rememberPlace();
    at('/reset-password?token=t');
    expect(readPlaceSuffix()).toBe('');
    expect(readPlaceSuffix({ remembered: true })).toBe('?next=%2Fapprovals#req-1');
    expect(readDestination({ remembered: true })).toBe('/approvals#req-1');
    at('/reset-password?token=t&next=%2Finvoices');
    expect(readDestination({ remembered: true })).toBe('/invoices');
    at('/reset-password?token=t');
    forgetPlace();
    expect(readDestination({ remembered: true })).toBeNull();
  });

  it('a page without a place clears the one remembered before', () => {
    at('/forgot-password?next=%2Finvoices');
    rememberPlace();
    at('/forgot-password');
    rememberPlace();
    expect(readDestination({ remembered: true })).toBeNull();
  });

  it('checks a remembered place again when it is read', () => {
    for (const stored of ['//evil.example.com/invoices', 'https://evil.example.com', '/admin#req-1', '%', 'x']) {
      sessionStorage.setItem('portal-sign-in-place', JSON.stringify({ place: stored, at: Date.now() }));
      expect(readPlaceSuffix({ remembered: true }), stored).toBe('');
      expect(readDestination({ remembered: true }), stored).toBeNull();
      expect(sessionStorage.getItem('portal-sign-in-place'), stored).toBeNull();
    }
  });

  describe('a remembered place ends after one hour', () => {
    const HOUR = 60 * 60 * 1000;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T10:00:00Z') });
      at('/forgot-password?next=%2Fapprovals#req-1');
      rememberPlace();
      at('/accept-invite?token=t');
    });
    afterEach(() => vi.useRealTimers());

    it('serves it up to the hour', () => {
      vi.setSystemTime(Date.now() + HOUR);
      expect(readDestination({ remembered: true })).toBe('/approvals#req-1');
    });

    it('ignores and removes it after the hour', () => {
      vi.setSystemTime(Date.now() + HOUR + 1);
      expect(readDestination({ remembered: true })).toBeNull();
      expect(sessionStorage.getItem('portal-sign-in-place')).toBeNull();
    });

    it('a new request starts a new hour', () => {
      vi.setSystemTime(Date.now() + HOUR - 1);
      at('/forgot-password?next=%2Finvoices');
      rememberPlace();
      at('/accept-invite?token=t');
      vi.setSystemTime(Date.now() + HOUR - 1);
      expect(readDestination({ remembered: true })).toBe('/invoices');
    });

    it.each([
      ['no time', '{"place":"/invoices"}'],
      ['a time that is no number', '{"place":"/invoices","at":"2026-12-30T10:00:00Z"}'],
      ['a time in the future', `{"place":"/invoices","at":${Date.parse('2026-12-30T10:00:01Z')}}`],
      ['the bare address', '/invoices'],
      ['an address that is no text', `{"place":7,"at":${Date.parse('2026-12-30T10:00:00Z')}}`],
      ['null', 'null'],
      ['broken JSON', '{"place":"/invoi']
    ])('ignores and removes a value with %s', (_name, stored) => {
      sessionStorage.setItem('portal-sign-in-place', stored);
      expect(readDestination({ remembered: true })).toBeNull();
      expect(sessionStorage.getItem('portal-sign-in-place')).toBeNull();
    });
  });
});

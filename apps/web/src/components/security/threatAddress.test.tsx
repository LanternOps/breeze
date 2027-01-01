import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, navigateTo } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), navigateTo: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('@/lib/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navigation')>()),
  navigateTo,
}));

import VulnerabilitiesPage from './VulnerabilitiesPage';
import { encodeScansHash, parseScansHash, threatHref } from './scansHash';
import { pressFilter, searchThreats, threatFilterKeys } from './threatFilterTestKit';
import { answer, reads, serve, settle, type Handler } from './readStatesTestKit';

const ID = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const threat = {
  id: ID, deviceId: 'dev-1', deviceName: 'WS-1', name: 'Emotet', category: 'trojan', severity: 'critical',
  status: 'active', detectedAt: '2026-06-20T00:00:00Z', filePath: 'C:\\x.exe',
};
const list: Handler = () => answer({
  data: [threat],
  pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
  summary: { total: 1, active: 1, quarantined: 0, critical: 1 },
});

beforeEach(() => {
  navigateTo.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { window.history.replaceState(null, '', window.location.pathname); });

describe('the address of a threat', () => {
  it('goes through the hash and back, with the filters of the list it came from', () => {
    const href = threatHref(ID, '#status=active&severity=critical&search=a%2Cb%20%26%20c');
    expect(href.startsWith('/security/scans#threats&threat=')).toBe(true);
    const state = parseScansHash(href.slice(href.indexOf('#')));
    expect(state).toMatchObject({ tab: 'threats', threat: ID });
    expect(state.from).toBe(`#${threatFilterKeys({ status: 'active', severity: 'critical' })}&q=a%2Cb%20%26%20c`);
    expect(encodeScansHash(state)).toBe(href.slice(href.indexOf('#')));
  });

  it('takes nothing but list filters as the way back', () => {
    expect(parseScansHash(`#threats&threat=${ID}&from=${encodeURIComponent('//evil.example/x')}`).from).toBe('#');
    expect(parseScansHash(`#threats&threat=${ID}`).from).toBeNull();
  });
});

describe('Threats page: a name opens the threat', () => {
  it('links the name in the table and in the card, and keeps every filter in the address', async () => {
    serve(fetchWithAuth, { '/security/threats': list });
    window.location.hash = '#status=active';
    render(<VulnerabilitiesPage />);
    await screen.findAllByRole('link', { name: 'Emotet' });
    pressFilter('high');
    searchThreats('emo');
    await waitFor(() => expect(window.location.hash).toBe(`#${threatFilterKeys({ status: 'active', severity: 'high' })}&q=emo`));
    await waitFor(() => {
      const links = screen.getAllByRole('link', { name: 'Emotet' });
      expect(links).toHaveLength(2);
      for (const link of links) {
        const href = link.getAttribute('href')!;
        expect(parseScansHash(href.slice(href.indexOf('#')))).toMatchObject({ threat: ID, from: window.location.hash });
      }
    });
  });

  it('reads the list with every filter of its address', async () => {
    serve(fetchWithAuth, { '/security/threats': list });
    window.location.hash = '#status=active&severity=high&category=trojan&search=emo';
    render(<VulnerabilitiesPage />);
    await settle();
    const url = String(fetchWithAuth.mock.lastCall![0]);
    for (const part of ['status=active', 'severity=high', 'category=trojan', 'search=emo']) expect(url).toContain(part);
    expect(screen.getByRole('textbox', { name: 'Search threats' })).toHaveValue('emo');
  });
});

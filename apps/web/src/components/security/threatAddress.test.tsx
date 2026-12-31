import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

import SecurityScansPage from './SecurityScansPage';
import VulnerabilitiesPage from './VulnerabilitiesPage';
import { encodeScansHash, parseScansHash, threatHref } from './scansHash';
import { follow, pressFilter, searchThreats, threatFilterKeys } from './threatFilterTestKit';
import { answer, reads, serve, settle, type Handler } from './readStatesTestKit';

const ID = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const threat = {
  id: ID, deviceId: 'dev-1', deviceName: 'WS-1', name: 'Emotet', category: 'trojan', severity: 'critical',
  status: 'active', detectedAt: '2026-06-20T00:00:00Z', filePath: 'C:\\x.exe',
};
const rule = {
  engine: 'legacy', ruleName: null, ruleId: null, ruleSetId: null, ruleSet: null,
  tags: [], matchedStrings: [], sha256: null, quarantinedTo: null, quarantineFailed: false,
};
const list: Handler = () => answer({
  data: [threat],
  pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
  summary: { total: 1, active: 1, quarantined: 0, critical: 1 },
});
const DETAILS = `/security/threats/${ID}/details`;
const details: Handler = () => answer({ data: { threat, rule } });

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

  it('opens the threat it names, also on a reload', async () => {
    serve(fetchWithAuth, { [DETAILS]: details, '/security/threats': list });
    window.location.hash = `#threats&threat=${ID}`;
    render(<SecurityScansPage />);
    expect(await screen.findByRole('heading', { name: 'Emotet' })).toBeInTheDocument();
    expect(reads(fetchWithAuth, DETAILS)).toBe(1);
  });

  it('Back from a threat of page 2 shows page 2, and so does a reload', async () => {
    const paged: Handler = (url) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      return answer({ data: [{ ...threat, name: `On page ${page}` }], pagination: { page, limit: 100, total: 135, totalPages: 2 } });
    };
    serve(fetchWithAuth, { [DETAILS]: details, '/security/threats': paged });
    window.location.hash = '#threats';
    const first = render(<SecurityScansPage />);
    fireEvent.click(await screen.findByTestId('security-threat-list-pager-next'));
    await screen.findAllByText('On page 2');
    expect(window.location.hash).toBe('#threats&page=2');
    fireEvent.click(screen.getAllByTestId(`threat-open-${ID}`)[0]!);
    fireEvent.click(await screen.findByTestId('security-threat-detail-close'));
    expect((await screen.findAllByText('On page 2')).length).toBeGreaterThan(0);
    expect(window.location.hash).toBe('#threats&page=2');

    first.unmount();
    render(<SecurityScansPage />);
    expect((await screen.findAllByText('On page 2')).length).toBeGreaterThan(0);
  });

  it('Back from page 2 of the threats shows page 1', async () => {
    const paged: Handler = (url) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      return answer({ data: [{ ...threat, name: `On page ${page}` }], pagination: { page, limit: 100, total: 135, totalPages: 2 } });
    };
    serve(fetchWithAuth, { '/security/threats': paged });
    window.location.hash = '#threats';
    render(<SecurityScansPage />);
    fireEvent.click(await screen.findByTestId('security-threat-list-pager-next'));
    await screen.findAllByText('On page 2');
    act(() => window.history.back());
    expect((await screen.findAllByText('On page 1')).length).toBeGreaterThan(0);
    expect(screen.queryByText('On page 2')).toBeNull();
    expect(window.location.hash).toBe('#threats');
  });

  it('says so when the threat is gone', async () => {
    serve(fetchWithAuth, { [DETAILS]: () => answer({ error: 'Threat not found' }, 404), '/security/threats': list });
    window.location.hash = `#threats&threat=${ID}`;
    render(<SecurityScansPage />);
    expect(await screen.findByTestId('security-threat-detail')).toHaveTextContent(/not found/i);
    fireEvent.click(screen.getByTestId('security-threat-detail-close'));
    expect(await screen.findByTestId('security-threat-list')).toBeInTheDocument();
  });

  it('a threat opened from the Threats tab gets its address, and Back shows the list as it was filtered', async () => {
    serve(fetchWithAuth, { [DETAILS]: details, '/security/threats': list });
    window.location.hash = '#threats';
    render(<SecurityScansPage />);
    await screen.findAllByTestId(`threat-open-${ID}`);
    pressFilter('critical');
    await waitFor(() => expect(String(fetchWithAuth.mock.lastCall![0])).toContain('severity=critical'));
    fireEvent.click((await screen.findAllByTestId(`threat-open-${ID}`))[0]!);
    expect(await screen.findByTestId('security-threat-detail')).toBeInTheDocument();
    const critical = threatFilterKeys({ severity: 'critical' }, 'threats.');
    expect(window.location.hash).toBe(`#threats&threat=${ID}&${critical}`);
    // What Back puts there.
    follow(`#threats&${critical}`);
    await waitFor(() => expect(screen.getByTestId('threats-filter-quick-critical')).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.queryByTestId('security-threat-detail')).toBeNull();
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

  it.each([
    ['a link of today', threatHref(ID, '#status=active')],
    ['one from before the bar', `#threats&threat=${ID}&from=${encodeURIComponent('#status=active')}`],
  ])('Back on the threat returns to that list with its filter: %s', async (_name, href) => {
    serve(fetchWithAuth, { [DETAILS]: details, '/security/threats': list });
    window.location.hash = href.slice(href.indexOf('#'));
    render(<SecurityScansPage />);
    fireEvent.click(await screen.findByTestId('security-threat-detail-close'));
    expect(navigateTo).toHaveBeenCalledWith(`/security/vulnerabilities#${threatFilterKeys({ status: 'active' })}`);
  });
});

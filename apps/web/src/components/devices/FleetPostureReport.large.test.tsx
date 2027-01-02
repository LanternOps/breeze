import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';
import { downloadBlob } from '../../lib/downloadBlob';
import { fetchWithAuth } from '../../stores/auth';
import FleetPostureReport from './FleetPostureReport';

/** Twelve organizations, whose ids stand in the opposite order of their names. */
const ORGS = Array.from({ length: 12 }, (_, i) => ({ id: `org-${String(12 - i).padStart(2, '0')}`, name: `Customer ${String.fromCharCode(65 + i)}` }));
const orgState = vi.hoisted(() => ({ organizations: [] as { id: string; name: string }[] }));

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { permissions: [{ resource: '*', action: '*' }] }, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner' }))}.x` } }),
}));
vi.mock('../../lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: unknown) => unknown) => selector({ organizations: orgState.organizations, currentOrgId: null }),
}));
vi.mock('./FleetPostureDrillDown', () => ({ FleetPostureDrillDown: () => <div data-testid="drill-down" /> }));

const counts = { totalDevices: 5, neverScanned: 0, stale: 0, scannedNoneDetected: 3, detectedDevices: 2, freshDetectedDevices: 2 };
const product = (name: string, deviceCount = 2, status = 'active') => ({ product: name, status, deviceCount, freshDeviceCount: deviceCount });

function answer(orgIds: string[]) {
  const byId = [...orgIds].sort();
  const data = (category: string, orgs: unknown[]) => ({ data: { category, stalenessDays: 7, totals: counts, orgs } });
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    const category = new URL(url, 'https://x.example.com').searchParams.get('category')!;
    const body = category === 'remoteAccess'
      ? data(category, byId.slice(0, 2).map((orgId) => ({ orgId, ...counts, products: [product('Splashtop', 1)] })))
      : data(category, byId.map((orgId) => ({ orgId, ...counts, products: [product('ScreenConnect'), product('ScreenConnect', 1, 'installed'), product('Datto RMM')] })));
    return { ok: true, status: 200, json: async () => body } as Response;
  });
}

const sections = () => screen.getAllByTestId('posture-org-section');
const names = () => sections().map((s) => within(s).getByRole('heading').textContent);
const openTables = () => sections().filter((s) => within(s).queryByRole('table')).length;
const load = async () => { render(<FleetPostureReport />); await screen.findAllByTestId('posture-org-section'); };
const find = (text: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Search organizations' }), { target: { value: text } });
};

beforeEach(() => {
  window.location.hash = '';
  orgState.organizations = ORGS;
  answer(ORGS.map((o) => o.id));
});

describe('remote-access products found at many organizations', () => {
  it('have one line each, with the devices and organizations, which opens the organizations by name', async () => {
    await load();
    const box = screen.getByTestId('posture-orphan-callout');
    const lines = within(box).getAllByRole('button');
    expect(lines.map((b) => b.textContent)).toEqual([
      'ScreenConnect· 36 devices · 12 organizations',
      'Splashtop· 2 devices · 2 organizations',
    ]);
    expect(within(box).queryByRole('link')).toBeNull();
    expect(lines[0]).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(lines[0]!);
    expect(lines[0]).toHaveAttribute('aria-expanded', 'true');
    const links = within(box).getAllByRole('link').map((a) => a.textContent);
    expect(links).toHaveLength(24);
    expect(links.slice(0, 3)).toEqual(['Customer A', 'Customer A', 'Customer B']);

    fireEvent.click(lines[0]!);
    expect(within(box).queryByRole('link')).toBeNull();
  });
});

describe('the tables of many organizations', () => {
  it('stand in the order of the names, and only the first ten are open', async () => {
    await load();
    expect(names()).toEqual(ORGS.map((o) => o.name));
    expect(openTables()).toBe(10);
    const last = sections()[11]!;
    // Closed, it still says how the organization stands.
    expect(within(last).getByTestId('posture-progress-enrolled')).toBeInTheDocument();
    const toggle = within(last).getByRole('button', { name: 'Products of Customer L' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(within(last).getByRole('table')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(within(last).queryByRole('table')).toBeNull();
  });

  it('open the one that holds the list named in the address, which stays open when that list is closed', async () => {
    window.location.hash = '#rmm&open=org-01,Datto%20RMM,active';
    await load();
    const last = sections()[11]!;
    expect(within(last).getByTestId('drill-down')).toBeInTheDocument();
    fireEvent.click(within(last).getByRole('button', { name: 'Datto RMM' }));
    expect(screen.queryByTestId('drill-down')).toBeNull();
    expect(within(last).getByRole('table')).toBeInTheDocument();
  });

  it('can be searched by the name of the organization; the address keeps the search, and the page says how many it shows', async () => {
    await load();
    find('customer l');
    await waitFor(() => expect(names()).toEqual(['Customer L']));
    expect(openTables()).toBe(1);
    expect(window.location.hash).toContain('q=customer%20l');
    expect(screen.getByTestId('posture-org-count')).toHaveTextContent('1 of 12 organizations');

    find('nobody');
    expect(await screen.findByTestId('posture-org-no-match')).toBeInTheDocument();
    expect(screen.queryAllByTestId('posture-org-section')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('posture-org-no-match-clear-filters'));
    expect(names()).toHaveLength(12);
    expect(window.location.hash).not.toContain('q=');
  });

  it('are all open on paper, with every organization of the remote-access products', async () => {
    await load();
    act(() => { window.dispatchEvent(new Event('beforeprint')); });
    expect(openTables()).toBe(12);
    expect(within(screen.getByTestId('posture-orphan-callout')).getAllByRole('link')).toHaveLength(26);
    act(() => { window.dispatchEvent(new Event('afterprint')); });
    expect(openTables()).toBe(10);
  });

  it('leave the downloaded file in the order of the answer, whole, also during a search', async () => {
    const blobs: Blob[] = [];
    vi.mocked(downloadBlob).mockImplementation((blob) => { blobs.push(blob); });
    await load();
    find('customer l');
    await waitFor(() => expect(sections()).toHaveLength(1));
    fireEvent.click(screen.getByTestId('posture-export-csv'));
    const csv = await blobs[0]!.text();
    expect(csv.indexOf('Customer L')).toBeLessThan(csv.indexOf('Customer A'));
  });

  it('have neither a search nor a button to close them when there are ten or fewer', async () => {
    answer(ORGS.slice(0, 10).map((o) => o.id));
    await load();
    expect(openTables()).toBe(10);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Products of/ })).toBeNull();
  });
});

// The EDR page as a person uses it: what is promoted already, one finding opened,
// the filters and their address, the numbers of a provider, and quarantine of a selection.
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, showToast } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
vi.mock('../../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), showToast }));
vi.mock('@/lib/navigation', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/navigation')>()), navigateTo: vi.fn() }));

import { navigateTo } from '@/lib/navigation';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import EdrPage from '../EdrPage';
import { answer, deferred, refuse, serve, settle, type Handler } from '../readStatesTestKit';
import { edrHash } from './edrFilter';
import { claimThreatRequests, releaseThreatRequests } from '../threatRequests';

const ORG = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const OTHER_ORG = '4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const ALL: Array<[string, string]> = [['*', '*']];
const signIn = (permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);

const threat = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `t${n}`, s1ThreatId: `vendor-${n}`, orgId: ORG, deviceId: `d${n}`, deviceName: `WS-${n}`, deviceDisplayName: null, threatName: `Threat ${n}`,
  classification: 'Ransomware', severity: 'high', status: 'active', processName: 'evil.exe', filePath: `C:\\bad${n}.exe`,
  mitreTactics: [{ name: 'Execution' }], detectedAt: `2026-06-2${n}T00:00:00.000Z`, resolvedAt: null, ...extra,
});
const huntress = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `h${n}`, huntressIncidentId: `hv-${n}`, orgId: ORG, deviceId: `d${n}`, deviceHostname: `WS-${n}`, title: `Foothold ${n}`, severity: 'high',
  category: 'malware', status: 'open', description: 'A service was added.', recommendation: 'Remove the service.', reportedAt: `2026-06-2${n}T00:00:00.000Z`, resolvedAt: null, ...extra,
});
const detection = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `e${n}`, orgId: ORG, provider: 'bitdefender', providerLabel: 'Bitdefender', vendorDetectionId: `bd-${n}`, severity: 'high', status: 'open', title: null,
  category: null, threatName: `Detection ${n}`, filePath: 'C:\\x.dll', processName: null, mitreTechniques: ['T1059'], detectedAt: '2026-06-20T00:00:00Z', resolvedAt: null,
  breezeDeviceId: 'd1', deviceName: 'WS-1', detached: false, promotedIncidentId: null, ...extra,
});
const coverage = { orgsWithEdr: 1, partial: false, notes: [] };
const provider = (key: string, extra: Record<string, unknown> = {}) => ({
  provider: key, label: key === 'bitdefender' ? 'Bitdefender' : 'Acme', endpoints: 9, linkedEndpoints: 8, unhealthyEndpoints: 2, openDetections: 3, lastDetectionSyncAt: null, ...extra,
});
/** A list route that pages through `rows`. */
const list = (rows: () => unknown[]): Handler => (url) => {
  const p = new URL(url, 'http://x').searchParams;
  const from = Number(p.get('offset') ?? 0);
  const all = rows();
  return answer({ data: all.slice(from, from + Number(p.get('limit'))), total: all.length, pagination: { total: all.length }, coverage });
};

let threats: unknown[];
let detections: unknown[];
let providers: unknown[];
let incidents: unknown[];
let routes: Record<string, Handler>;
beforeEach(() => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  showToast.mockReset();
  vi.mocked(navigateTo).mockReset();
  signIn(ALL);
  useOrgStore.setState({ organizations: [{ id: ORG, name: 'Acme Dental' }, { id: OTHER_ORG, name: 'Bolt Law' }] as never, organizationsLoaded: true, currentOrgId: null, allOrgs: true, error: null });
  threats = [threat(1), threat(2), threat(3)];
  detections = [detection(1)];
  providers = [];
  incidents = [];
  routes = {
    '/s1/threats': list(() => threats),
    '/s1/threat-action': () => answer({ data: {} }),
    '/huntress/incidents': list(() => [huntress(1), huntress(2)]),
    '/edr/detections': list(() => detections),
    '/edr/status': () => answer({ data: { providers, coverage } }),
    '/incidents': () => answer({ data: incidents, pagination: { total: incidents.length } }),
  };
  serve(fetchWithAuth, routes);
});
afterEach(() => {
  act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] }));
  window.history.replaceState(null, '', window.location.pathname);
});

const open = async (hash = '') => {
  window.history.replaceState(null, '', `${window.location.pathname}${hash}`);
  const view = render(<EdrPage />);
  await settle();
  return view;
};
const table = () => within(screen.getByTestId('responsive-table-desktop'));
const asked = (path: string) => fetchWithAuth.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(path)).map((url) => Object.fromEntries(new URL(url, 'http://x').searchParams));
const sent = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/s1/threat-action').map(([, init]) => JSON.parse(String((init as RequestInit).body)));
const follow = async (hash: string) => {
  act(() => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  await settle();
};

describe('how bad a finding is', () => {
  it.each([['SentinelOne', '', 't1', 'Threat 1', 'Active'], ['Huntress', '#huntress', 'h1', 'Foothold 1', 'Open']])(
    '%s: stands by its name, with the words of what it is', async (_name, hash, row, name, status) => {
      await open(hash);
      const cell = table().getByTestId(new RegExp(`-row-${row}$`)).querySelector(`[data-testid$="-open-${row}"]`)!.closest('td')!;
      expect(cell.textContent).toBe(`${name}Severity: HighStatus: ${status}`);
      expect(table().queryByRole('columnheader', { name: 'Severity' })).toBeNull();
      expect(table().queryByRole('columnheader', { name: 'Status' })).toBeNull();
    });
});

describe('a finding that became an incident earlier', () => {
  it.each([
    ['SentinelOne', '', 's1', 't', 's1_threat', 'vendor-1', 'sentinelone-threat'],
    ['Huntress', '#huntress', 'huntress', 'h', 'huntress_incident', 'hv-1', 'huntress-incident'],
  ])('%s: the row links to the incident, and only that row', async (_name, hash, id, row, sourceType, sourceRef, classification) => {
    incidents = [{ id: 'inc-1', orgId: ORG, sourceType, sourceRef }, { id: 'inc-2', orgId: OTHER_ORG, sourceType, sourceRef: sourceRef.replace('1', '2') }];
    await open(hash);
    expect(table().getByTestId(`${id}-promoted-${row}1`)).toHaveAttribute('href', '/incidents/inc-1');
    expect(table().queryByTestId(`${id}-promote-${row}1`)).toBeNull();
    // The same reference in another organization is another finding.
    expect(table().getByTestId(`${id}-promote-${row}2`)).toBeInTheDocument();
    expect(asked('/incidents')[0]).toMatchObject({ classification, startDate: '2026-06-21T00:00:00.000Z' });
  });

  it('is not asked for without the permission to read incidents, and a refused read leaves the button', async () => {
    signIn([['devices', 'read'], ['alerts', 'write']]);
    const { unmount } = await open();
    expect(asked('/incidents')).toEqual([]);
    unmount();
    signIn(ALL);
    routes['/incidents'] = refuse;
    await open();
    expect(table().getByTestId('s1-promote-t1')).toBeInTheDocument();
  });
});

describe('an incident that names an id which its provider gave twice', () => {
  const promoted = (extra: Record<string, unknown> = {}) => ({ id: 'inc-1', orgId: ORG, sourceType: 's1_threat', sourceRef: 'vendor-1', affectedDevices: [], ...extra });

  it('is offered on neither of two findings, and neither can be promoted again', async () => {
    threats = [threat(1), threat(2, { s1ThreatId: 'vendor-1' }), threat(3)];
    incidents = [promoted({ affectedDevices: ['d1'] })];
    await open();
    for (const id of ['t1', 't2']) {
      expect(table().getByTestId(`s1-incident-unsure-${id}`)).toHaveTextContent('may be about another finding');
      expect(table().queryByTestId(`s1-promoted-${id}`)).toBeNull();
      expect(table().queryByTestId(`s1-promote-${id}`)).toBeNull();
    }
    expect(table().getByTestId('s1-promote-t3')).toBeInTheDocument();
  });

  it('is not offered when the second finding is on another page', async () => {
    threats = [...Array.from({ length: 100 }, (_, i) => threat(i + 1, { detectedAt: '2026-06-20T00:00:00Z' })), threat(999, { s1ThreatId: 'vendor-1', detectedAt: '2025-01-01T00:00:00Z' })];
    incidents = [promoted()];
    await open();
    expect(table().getByTestId('s1-incident-unsure-t1')).toBeInTheDocument();
  });

  it('is not offered on a finding of another device than the incident names, but on one of the same', async () => {
    incidents = [promoted({ affectedDevices: ['another'] }), promoted({ id: 'inc-2', sourceRef: 'vendor-2', affectedDevices: ['d2'] })];
    await open();
    expect(table().getByTestId('s1-incident-unsure-t1')).toBeInTheDocument();
    expect(table().getByTestId('s1-promoted-t2')).toHaveAttribute('href', '/incidents/inc-2');
  });

  it('with more findings than are read, only the device settles it', async () => {
    incidents = [promoted(), promoted({ id: 'inc-2', sourceRef: 'vendor-2', affectedDevices: ['d2'] })];
    routes['/s1/threats'] = () => answer({ data: threats, pagination: { total: 5000 } });
    await open();
    expect(table().getByTestId('s1-incident-unsure-t1')).toBeInTheDocument();
    expect(table().getByTestId('s1-promoted-t2')).toBeInTheDocument();
  });
});

describe('a Huntress finding without a date', () => {
  it('links to its incident after a reload: no time limits the search', async () => {
    routes['/huntress/incidents'] = list(() => [huntress(1, { reportedAt: null }), huntress(2)]);
    const all = [{ id: 'inc-1', orgId: ORG, sourceType: 'huntress_incident', sourceRef: 'hv-1', detectedAt: '2026-12-01T00:00:00Z' }];
    routes['/incidents'] = (url) => {
      const end = new URL(url, 'http://x').searchParams.get('endDate');
      const data = all.filter((row) => !end || row.detectedAt <= end);
      return answer({ data, pagination: { total: data.length } });
    };
    await open('#huntress');
    expect(table().getByTestId('huntress-promoted-h1')).toHaveAttribute('href', '/incidents/inc-1');
  });
});

describe('the details of a finding', () => {
  it('open from its name, say what the provider sent, and link the device', async () => {
    await open();
    fireEvent.click(table().getByRole('button', { name: 'Threat 1' }));
    const drawer = within(screen.getByRole('dialog', { name: 'Threat 1' }));
    for (const text of ['C:\\bad1.exe', 'evil.exe', 'Ransomware', 'Execution', 'vendor-1']) expect(drawer.getByText(text)).toBeInTheDocument();
    expect(drawer.getByRole('link', { name: 'WS-1' })).toHaveAttribute('href', '/devices/d1');
    expect(drawer.getByTestId('s1-promote-t1')).toBeInTheDocument();
    expect(window.location.hash).toBe('#open=t1');
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('show the words of Huntress', async () => {
    await open('#huntress&open=h2');
    const drawer = within(screen.getByRole('dialog', { name: 'Foothold 2' }));
    expect(drawer.getByText('A service was added.')).toBeInTheDocument();
    expect(drawer.getByText('Remove the service.')).toBeInTheDocument();
  });

  it('Back closes them, and so does Close, on the same list', async () => {
    await open('#huntress');
    fireEvent.click(table().getByTestId('huntress-row-h1'));
    expect(window.location.hash).toBe('#huntress&open=h1');
    fireEvent.click(screen.getByTestId('huntress-details-close'));
    await waitFor(() => expect(window.location.hash).toBe('#huntress'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(table().getByTestId('huntress-row-h1')).toBeInTheDocument();
  });

  it('the Back button closes them, on the same list', async () => {
    await open('#huntress');
    fireEvent.click(table().getByTestId('huntress-row-h1'));
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#huntress');
    expect(table().getByTestId('huntress-row-h1')).toBeInTheDocument();
  });

  it('closing twice at once takes back one step, not two', async () => {
    window.history.replaceState(null, '', '/before');
    window.history.pushState(null, '', '/security/edr#huntress');
    render(<EdrPage />);
    await settle();
    fireEvent.click(table().getByTestId('huntress-row-h1'));
    const close = screen.getByTestId('huntress-details-close');
    act(() => { close.click(); close.click(); });
    await waitFor(() => expect(window.location.hash).toBe('#huntress'));
    await settle();
    expect(window.location.pathname).toBe('/security/edr');
    // The entry before the list is the next one back.
    act(() => window.history.back());
    await waitFor(() => expect(window.location.pathname).toBe('/before'));
  });

  it('say that the list could not be read, with Retry, rather than load for ever', async () => {
    routes['/s1/threats'] = () => answer({}, 500);
    await open('#sentinelone&open=t1');
    const drawer = within(screen.getByRole('dialog'));
    expect(drawer.queryByTestId('s1-details-loading')).toBeNull();
    routes['/s1/threats'] = list(() => threats);
    fireEvent.click(within(drawer.getByTestId('s1-details-error')).getByRole('button', { name: /retry/i }));
    await settle();
    expect(screen.getByRole('dialog', { name: 'Threat 1' })).toBeInTheDocument();
  });

  it('say why nothing can be done when the read after an action fails', async () => {
    await open();
    fireEvent.click(table().getByTestId('s1-row-t1'));
    routes['/s1/threats'] = () => answer({}, 500);
    fireEvent.click(screen.getByTestId('s1-refresh'));
    await settle();
    const drawer = within(screen.getByRole('dialog', { name: 'Threat 1' }));
    expect(drawer.queryByTestId('s1-threat-kill-t1')).toBeNull();
    routes['/s1/threats'] = list(() => threats);
    fireEvent.click(drawer.getByTestId('s1-details-stale-retry'));
    await settle();
    expect(drawer.getByTestId('s1-threat-kill-t1')).toBeInTheDocument();
  });

  it('a link finds a finding whose provider renamed it since', async () => {
    routes['/huntress/incidents'] = (url) => (new URL(url, 'http://x').searchParams.get('search') ? answer({ data: [], total: 0, pagination: { total: 0 } }) : list(() => [huntress(1), huntress(2)])(url));
    await open('#huntress&q=Former%20name&open=h2');
    expect(screen.getByRole('dialog', { name: 'Foothold 2' })).toBeInTheDocument();
  });

  it('a link finds a finding of another page', async () => {
    threats = Array.from({ length: 130 }, (_, i) => threat(i + 1, { detectedAt: '2026-06-20T00:00:00Z' }));
    await open('#sentinelone&open=t120');
    expect(screen.getByRole('dialog', { name: 'Threat 120' })).toBeInTheDocument();
  });

  it('say that a finding is not in the list, and that it could not be looked up', async () => {
    const { unmount } = await open('#sentinelone&open=nowhere');
    expect(screen.getByTestId('s1-details-not-found')).toBeInTheDocument();
    unmount();
    routes['/s1/threats'] = (url) => (url.includes('limit=200') ? answer({}, 500) : list(() => threats)(url));
    await open('#sentinelone&open=nowhere');
    expect(screen.getByTestId('s1-details-error')).toBeInTheDocument();
    expect(screen.queryByTestId('s1-details-not-found')).toBeNull();
  });

  it('stay open when a refresh finds the finding gone, and then offer nothing to do', async () => {
    await open();
    fireEvent.click(table().getByTestId('s1-row-t1'));
    threats = [threat(2)];
    fireEvent.click(screen.getByTestId('s1-refresh'));
    await settle();
    const drawer = within(screen.getByRole('dialog', { name: 'Threat 1' }));
    expect(drawer.getByTestId('s1-details-gone')).toBeInTheDocument();
    expect(drawer.queryByTestId('s1-threat-kill-t1')).toBeNull();
    expect(drawer.queryByTestId('s1-promote-t1')).toBeNull();
  });
});

describe('the filters', () => {
  const add = (tab: string, field: string) => {
    fireEvent.click(screen.getByTestId(`${tab}-filter-add`));
    fireEvent.click(screen.getByTestId(`${tab}-filter-field-${field}`));
  };

  it.each([
    ['', 's1', '/s1/threats'],
    ['#huntress', 'huntress', '/huntress/incidents'],
    ['#other-edr', 'other-edr', '/edr/detections'],
  ])('narrow %s to one organization, and a copy of the address opens the same list', async (hash, id, path) => {
    providers = [provider('bitdefender')];
    const { unmount } = await open(hash);
    add(id, 'organization');
    fireEvent.change(screen.getByTestId(`${id}-filter-organization`), { target: { value: OTHER_ORG } });
    const apply = screen.queryByTestId(`${id}-filter-chip-organization-apply`);
    if (apply) fireEvent.click(apply);
    await settle();
    expect(asked(path).at(-1)).toMatchObject({ orgId: OTHER_ORG, offset: '0' });
    expect(screen.getByTestId(`${id}-filter`)).toHaveTextContent('Bolt Law');
    const address = window.location.hash;
    expect(address).toMatch(/filters=/);
    unmount();
    await open(address);
    expect(asked(path).at(-1)).toMatchObject({ orgId: OTHER_ORG });
  });

  it('find one of many organizations by its name, from the keyboard', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: OTHER_ORG.replace(/32$/, String(40 + i)), name: `Customer ${i}` }));
    useOrgStore.setState({ organizations: many as never });
    await open();
    add('s1', 'organization');
    const field = screen.getByLabelText('Organization', { selector: 'button' });
    expect(field).toHaveFocus();
    expect(field).toHaveTextContent('Select a value');
    fireEvent.keyDown(field, { key: 'Enter' });
    const search = screen.getByTestId('s1-filter-organization-search');
    fireEvent.change(search, { target: { value: 'customer 7' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.click(screen.getByTestId('s1-filter-chip-organization-apply'));
    await settle();
    expect(asked('/s1/threats').at(-1)).toMatchObject({ orgId: many[7]!.id });
    expect(screen.getByTestId('s1-filter')).toHaveTextContent('Customer 7');
  });

  it('offer no organization while one is chosen at the top of the page', async () => {
    useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
    await open();
    fireEvent.click(screen.getByTestId('s1-filter-add'));
    expect(screen.getByTestId('s1-filter-field-detectedAt')).toBeInTheDocument();
    expect(screen.queryByTestId('s1-filter-field-organization')).toBeNull();
  });

  it('offer a date only where the server takes one', async () => {
    await open('#huntress');
    fireEvent.click(screen.getByTestId('huntress-filter-add'));
    expect(screen.getByTestId('huntress-filter-field-severity')).toBeInTheDocument();
    expect(screen.queryByTestId('huntress-filter-field-detectedAt')).toBeNull();
  });

  it('an address that cannot be read loads nothing, says so and can be cleared', async () => {
    await open('#huntress&filters=nonsense');
    expect(asked('/huntress/incidents')).toEqual([]);
    const clear = within(screen.getByTestId('huntress-list')).getByTestId('huntress-held-clear');
    clear.focus();
    fireEvent.click(clear);
    await settle();
    // The button is gone; the keyboard goes on from the list, not from the top of the page.
    expect(screen.getByTestId('huntress-list')).toContainElement(document.activeElement as HTMLElement);
    expect(table().getByTestId('huntress-row-h1')).toBeInTheDocument();
  });

  it('a refused link of another organization leaves no finding behind when it is cleared', async () => {
    useOrgStore.setState({ currentOrgId: OTHER_ORG, allOrgs: false });
    // The provider gave the same id to a threat of the organization in view.
    threats = [threat(1, { orgId: OTHER_ORG, s1ThreatId: 't-foreign' })];
    await open(`#${edrHash('sentinelone', { conditions: [{ field: 'organization', operator: 'equals', value: ORG }], open: 't-foreign' })}`);
    expect(asked('/s1/threats')).toEqual([]);
    fireEvent.click(within(screen.getByTestId('s1-list')).getByTestId('s1-held-clear'));
    await settle();
    expect(window.location.hash).not.toContain('open=');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(table().getByTestId('s1-row-t1')).toBeInTheDocument();
  });

  it('a reload keeps the size of the page, and with it the rows of page 2', async () => {
    threats = Array.from({ length: 130 }, (_, i) => threat(i + 1, { detectedAt: '2026-06-20T00:00:00Z' }));
    const { unmount } = await open();
    fireEvent.change(screen.getByTestId('s1-pages-size'), { target: { value: '25' } });
    await settle();
    fireEvent.click(screen.getByTestId('s1-pages-next'));
    await settle();
    expect(table().getByTestId('s1-row-t26')).toBeInTheDocument();
    const address = window.location.hash;
    unmount();
    await open(address);
    expect(screen.getByTestId('s1-pages-size')).toHaveValue('25');
    expect(table().getByTestId('s1-row-t26')).toBeInTheDocument();
    expect(table().queryByTestId('s1-row-t101')).toBeNull();
  });

  it('a size that no page has is not asked for', async () => {
    await open('#size=5000');
    expect(asked('/s1/threats')[0]).toMatchObject({ limit: '100' });
  });

  it('of one tab do not follow to the next, and Back brings them again', async () => {
    await open();
    fireEvent.click(screen.getByTestId('s1-filter-quick-critical'));
    await settle();
    const former = window.location.hash;
    fireEvent.click(screen.getByTestId('edr-tab-huntress'));
    await settle();
    expect(window.location.hash).toBe('#huntress');
    expect(asked('/huntress/incidents').every((q) => !('severity' in q))).toBe(true);
    await follow(former || '#');
    expect(asked('/s1/threats').at(-1)).toMatchObject({ severity: 'critical' });
  });
});

describe('the other providers', () => {
  it('a number opens the detections that it counts', async () => {
    providers = [provider('bitdefender'), provider('acme', { connectionId: 'a', connectionStatus: 'connected' }), provider('acme', { connectionId: 'b', connectionStatus: 'connected' })];
    await open('#other-edr');
    const link = screen.getByRole('link', { name: 'Show the 3 open detections of Bitdefender' });
    await follow(link.getAttribute('href')!);
    expect(asked('/edr/detections').at(-1)).toMatchObject({ provider: 'bitdefender', status: 'open' });
    // Two connections of one provider: the list cannot be narrowed to either.
    expect(screen.queryByTestId('other-edr-open-detections-acme')).toBeNull();
  });

  it('says that closed detections are left out until a status is chosen', async () => {
    providers = [provider('bitdefender')];
    await open('#other-edr');
    expect(screen.getByTestId('other-edr-open-only')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('other-edr-filter-quick-all'));
    await settle();
    expect(asked('/edr/detections').at(-1)).toMatchObject({ status: 'all' });
    expect(screen.queryByTestId('other-edr-open-only')).toBeNull();
  });

  it('the page names no two providers as if they were all', async () => {
    providers = [provider('bitdefender')];
    await open();
    expect(screen.getByText(/EDR providers you connected/)).toBeInTheDocument();
    expect(screen.queryByText(/from SentinelOne and Huntress/)).toBeNull();
  });

  it('a link to a provider that is gone opens the first tab without the filters of the other', async () => {
    await open('#other-edr&filters=nonsense');
    expect(screen.getByTestId('s1-row-t1')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
  });

  it('a link to them says that they may not be read, and keeps its address', async () => {
    routes['/edr/status'] = refuse;
    await open('#other-edr&open=e1');
    expect(screen.getByTestId('edr-other-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('s1-list')).toBeNull();
    expect(window.location.hash).toBe('#other-edr&open=e1');
    // On another tab that is nobody's question.
    fireEvent.click(screen.getByTestId('edr-tab-huntress'));
    await settle();
    expect(screen.queryByTestId('edr-other-denied')).toBeNull();
    expect(table().getByTestId('huntress-row-h1')).toBeInTheDocument();
  });

  it('a link to them keeps its address when they could not be read, and opens the finding after Retry', async () => {
    routes['/edr/status'] = () => answer({}, 500);
    await open('#other-edr&open=e1');
    expect(window.location.hash).toBe('#other-edr&open=e1');
    providers = [provider('bitdefender')];
    routes['/edr/status'] = () => answer({ data: { providers, coverage } });
    fireEvent.click(screen.getByTestId('edr-other-status-retry'));
    await settle();
    expect(screen.getByRole('dialog', { name: 'Detection 1' })).toBeInTheDocument();
  });

  it('a link to them says that they could not be read, and shows no other list in their place', async () => {
    routes['/edr/status'] = () => answer({}, 500);
    await open('#other-edr');
    expect(screen.getByTestId('edr-other-status-error')).toBeInTheDocument();
    expect(screen.queryByTestId('s1-list')).toBeNull();
  });
});

describe('quarantine of several threats', () => {
  const tick = (...ids: string[]) => ids.forEach((id) => fireEvent.click(table().getByTestId(`s1-select-${id}`)));
  const press = () => fireEvent.click(screen.getByTestId('s1-bulk-action-quarantine'));

  it('asks with every threat and device, then sends one request for each and says so once', async () => {
    await open();
    expect(table().queryByRole('button', { name: 'Quarantine' })).toBeNull();
    tick('t1', 't3');
    expect(screen.getByTestId('s1-bulk-count')).toHaveTextContent('2 selected');
    press();
    const dialog = screen.getByTestId('s1-quarantine-dialog');
    expect(dialog).toHaveTextContent('Quarantine 2 threats?');
    expect(dialog).toHaveTextContent('“Threat 1” on WS-1, organization Acme Dental');
    expect(dialog).toHaveTextContent('“Threat 3” on WS-3');
    expect(sent()).toEqual([]);
    fireEvent.click(screen.getByTestId('s1-quarantine-confirm'));
    await settle();
    expect(sent()).toEqual([{ orgId: ORG, action: 'quarantine', threatIds: ['t1'] }, { orgId: ORG, action: 'quarantine', threatIds: ['t3'] }]);
    expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Quarantine of 2 threats was requested from SentinelOne', detail: undefined }]]);
    expect(screen.queryByTestId('s1-bulk')).toBeNull();
  });

  it('lists every threat that was not requested, with the reason, and keeps those ticked', async () => {
    threats = Array.from({ length: 7 }, (_, i) => threat(i + 1));
    routes['/s1/threat-action'] = (_url, init) => (String(init?.body).includes('t2"') ? answer({ data: {} }) : answer({ error: 'SentinelOne refused it' }, 502));
    await open();
    tick('t1', 't2', 't3', 't4', 't5', 't6');
    press();
    fireEvent.click(screen.getByTestId('s1-quarantine-confirm'));
    await settle();
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'error', message: 'Quarantine was requested for 1 of 6 threats' })]]);
    const refused = within(screen.getByTestId('s1-quarantine-refused'));
    expect(refused.getAllByRole('listitem').map((li) => li.textContent)).toEqual(
      [1, 3, 4, 5, 6].map((n) => expect.stringMatching(new RegExp(`Threat ${n}”.*WS-${n}.*SentinelOne refused it`))),
    );
    expect(screen.getByTestId('s1-bulk-count')).toHaveTextContent('5 selected');
    expect(table().getByTestId('s1-select-t2')).not.toBeChecked();
    fireEvent.click(refused.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('s1-quarantine-refused')).toBeNull();
  });

  it('names every threat, and counts only the devices that Breeze knows', async () => {
    threats = [...Array.from({ length: 6 }, (_, i) => threat(i + 1)), threat(7, { deviceId: 'd1' }), threat(8, { deviceId: null, deviceName: null }), threat(9, { deviceId: null, deviceName: null })];
    await open();
    fireEvent.click(table().getByTestId('s1-select-page'));
    press();
    const dialog = within(screen.getByTestId('s1-quarantine-dialog'));
    const targets = dialog.getAllByRole('listitem').map((li) => li.textContent);
    expect(targets).toHaveLength(9);
    for (let n = 1; n <= 9; n += 1) expect(targets.some((text) => text!.includes(`Threat ${n}`))).toBe(true);
    expect(dialog.getByText('On 6 devices.')).toBeInTheDocument();
    expect(dialog.getByText('2 threats have no device that Breeze knows.')).toBeInTheDocument();
    // The keyboard can scroll the list.
    expect(dialog.getByTestId('s1-quarantine-targets')).toHaveAttribute('tabindex', '0');
  });

  it('a double click on the confirm button sends each request once', async () => {
    await open();
    tick('t1', 't2');
    press();
    const confirm = screen.getByTestId('s1-quarantine-confirm');
    act(() => { confirm.click(); confirm.click(); });
    await settle();
    expect(sent().map((body) => body.threatIds)).toEqual([['t1'], ['t2']]);
    expect(showToast.mock.calls).toEqual([[expect.objectContaining({ type: 'success' })]]);
  });

  /** Two threats, of which the first request waits and the second is refused. */
  const startSlowBatch = async () => {
    const first = deferred<Response>();
    routes['/s1/threat-action'] = (_url, init) => (String(init?.body).includes('"t1"') ? first.promise : answer({ error: 'SentinelOne refused it' }, 502));
    tick('t1', 't2');
    press();
    fireEvent.click(screen.getByTestId('s1-quarantine-confirm'));
    await settle();
    return async () => {
      first.resolve(answer({ data: {} }));
      await settle();
    };
  };

  it('keeps the refused ones when another tab is opened while it sends', async () => {
    await open();
    const finish = await startSlowBatch();
    fireEvent.click(screen.getByTestId('edr-tab-huntress'));
    await settle();
    await finish();
    expect(sent()).toHaveLength(2);
    expect(screen.getByTestId('s1-quarantine-refused')).toHaveTextContent('Threat 2');
    fireEvent.click(screen.getByTestId('edr-tab-sentinelone'));
    await settle();
    expect(screen.getByTestId('s1-quarantine-refused')).toHaveTextContent('SentinelOne refused it');
  });

  it('takes no second batch while one sends, also after a look at another tab', async () => {
    await open();
    const finish = await startSlowBatch();
    fireEvent.click(screen.getByTestId('edr-tab-huntress'));
    await settle();
    fireEvent.click(screen.getByTestId('edr-tab-sentinelone'));
    await settle();
    tick('t3');
    press();
    expect(screen.queryByTestId('threat-action-dialog')).toBeNull();
    await finish();
  });

  it('keeps the refused ones for the organization it was started in, and shows them in no other', async () => {
    useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
    await open();
    const finish = await startSlowBatch();
    act(() => useOrgStore.setState({ currentOrgId: OTHER_ORG }));
    await settle();
    await finish();
    // Each request is of the organization of its threat.
    expect(sent().map((body) => body.orgId)).toEqual([ORG, ORG]);
    expect(screen.queryByTestId('s1-quarantine-refused')).toBeNull();
    act(() => useOrgStore.setState({ currentOrgId: ORG }));
    await settle();
    expect(screen.getByTestId('s1-quarantine-refused')).toHaveTextContent('Threat 2');
  });

  it('another page during a batch keeps its own ticks and the result', async () => {
    threats = Array.from({ length: 130 }, (_, i) => threat(i + 1, { detectedAt: '2026-06-20T00:00:00Z' }));
    await open();
    const finish = await startSlowBatch();
    fireEvent.click(screen.getByTestId('s1-pages-next'));
    await settle();
    tick('t105');
    await finish();
    expect(table().getByTestId('s1-select-t105')).toBeChecked();
    expect(screen.getByTestId('s1-quarantine-refused')).toHaveTextContent('Threat 2');
  });

  it('a question does not outlive the organization it was asked in', async () => {
    useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
    await open();
    tick('t1', 't2');
    press();
    act(() => useOrgStore.setState({ currentOrgId: OTHER_ORG }));
    await settle();
    expect(screen.queryByTestId('s1-quarantine-dialog')).toBeNull();
  });

  it('leaves what was ticked for something else', async () => {
    await open();
    tick('t1', 't2');
    fireEvent.click(table().getByTestId('s1-threat-kill-t3'));
    fireEvent.click(screen.getByTestId('threat-action-confirm'));
    await settle();
    expect(sent()).toEqual([{ orgId: ORG, action: 'kill', threatIds: ['t3'] }]);
    expect(screen.getByTestId('s1-bulk-count')).toHaveTextContent('2 selected');
  });

  it('holds back while a request for the only ticked device is under way', async () => {
    await open();
    tick('t1');
    act(() => { claimThreatRequests(['s1:device:d1']); });
    expect(screen.getByTestId('s1-bulk-action-quarantine')).toHaveAttribute('aria-disabled', 'true');
    act(() => releaseThreatRequests(['s1:device:d1']));
  });

  it('drops the ticks with another filter, and ticks nothing that cannot be quarantined', async () => {
    threats = [threat(1), threat(2, { status: 'resolved' }), threat(3, { integrationDisconnected: true })];
    await open();
    expect(table().getByTestId('s1-select-t2')).toBeDisabled();
    fireEvent.click(table().getByTestId('s1-select-page'));
    expect(screen.getByTestId('s1-bulk-count')).toHaveTextContent('1 selected');
    fireEvent.click(screen.getByTestId('s1-filter-quick-high'));
    await settle();
    expect(screen.queryByTestId('s1-bulk')).toBeNull();
  });

  it('is not offered without devices:execute', async () => {
    signIn([['devices', 'read'], ['alerts', 'read']]);
    await open();
    expect(table().queryByRole('checkbox')).toBeNull();
    fireEvent.click(table().getByTestId('s1-row-t1'));
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Quarantine' })).toBeNull();
  });
});

describe('another organization', () => {
  it('leaves nothing of the former one: neither rows, nor ticks, nor a late answer', async () => {
    useOrgStore.setState({ currentOrgId: ORG, allOrgs: false });
    const late = deferred<Response>();
    await open();
    fireEvent.click(table().getByTestId('s1-select-t1'));
    routes['/s1/threats'] = () => late.promise;
    fireEvent.click(screen.getByTestId('s1-refresh'));
    routes['/s1/threats'] = list(() => [threat(9, { orgId: OTHER_ORG })]);
    act(() => useOrgStore.setState({ currentOrgId: OTHER_ORG }));
    await settle();
    late.resolve(answer({ data: [threat(1)], pagination: { total: 1 } }));
    await settle();
    expect(table().getByTestId('s1-row-t9')).toBeInTheDocument();
    expect(table().queryByTestId('s1-row-t1')).toBeNull();
    expect(screen.queryByTestId('s1-bulk')).toBeNull();
  });
});

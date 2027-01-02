/** The finding that started the incident: which one it is, and that its link opens it on the EDR page. */
import '@/lib/i18n';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));

import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import EdrPage from '../security/EdrPage';
import { answer, serve, settle, type Handler } from '../security/readStatesTestKit';
import IncidentDetailPage from './IncidentDetailPage';

const ORG = '3f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32';
const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const LINK = 'incident-source-finding-link';
const signIn = (...resources: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: resources.map((resource) => ({ resource, action: 'read' })) } } as never);
const show = (org: string | null) => useOrgStore.setState({
  organizations: [{ id: ORG, name: 'Acme Dental' }] as never, organizationsLoaded: true, currentOrgId: org, allOrgs: org === null, error: null,
});
const incident = (extra: Record<string, unknown>) => ({
  id: ID, orgId: ORG, severity: 'p1', status: 'analyzing', classification: null, summary: null, detectedAt: '2026-06-20T00:00:00Z',
  containedAt: null, resolvedAt: null, closedAt: null, affectedDevices: [], ...extra,
});
const base = { orgId: ORG, severity: 'high', deviceId: null, deviceName: 'WS-1', deviceHostname: 'WS-1' };
/** Only what the request asks for, as the route does: by organization, and by a part of the name. */
const list = (name: 'threatName' | 'title', rows: Array<Record<string, unknown>>): Handler => (url) => {
  const p = new URL(url, 'http://x').searchParams;
  const found = rows.filter((r) => p.get('orgId') === ORG && String(r[name]).includes(p.get('search') ?? '') && (r.status === 'open' || r.status === 'active' || p.get('status') === 'all' || name === 'title'));
  return answer({ data: found, total: found.length, pagination: { total: found.length }, coverage: { partial: false, notes: [] } });
};

beforeEach(() => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  signIn('alerts', 'devices');
  show(null);
});
afterEach(() => {
  show(null);
  window.history.replaceState(null, '', '/');
});

const open = async (extra: Record<string, unknown>, more: Record<string, Handler> = {}) => {
  serve(fetchWithAuth, {
    [`/incidents/${ID}`]: () => answer({ incident: incident(extra), timeline: [], actions: [], evidence: [] }),
    '/s1/threats': list('threatName', [{ ...base, id: 'x', s1ThreatId: 'v-0', threatName: 'Emotet', status: 'active' }, { ...base, id: 't1', s1ThreatId: 'v-1', threatName: 'Emotet', status: 'active' }]),
    '/huntress/incidents': list('title', [{ ...base, id: 'h1', huntressIncidentId: 'hv-1', title: 'Foothold & more', status: 'resolved' }]),
    '/edr/detections': list('threatName', [{ ...base, id: 'd-1', provider: 'acme', providerLabel: 'Acme', threatName: 'Beacon', status: 'resolved', mitreTechniques: [], vendorDetectionId: 'a' }]),
    '/edr/status': () => answer({ data: { providers: [{ provider: 'acme', label: 'Acme', endpoints: 1, linkedEndpoints: 1, unhealthyEndpoints: 0, openDetections: 0, lastDetectionSyncAt: null }], coverage: { partial: false, notes: [] } } }),
    ...more,
  });
  window.history.replaceState(null, '', `/incidents/${ID}`);
  const view = render(<IncidentDetailPage incidentId={ID} />);
  await screen.findByTestId('incident-title');
  await settle();
  return view;
};

describe('the finding that started the incident', () => {
  it.each([
    ['SentinelOne threat', { title: 'SentinelOne: Emotet', sourceType: 's1_threat', sourceRef: 'v-1' }, 'Emotet', 'v-1'],
    ['Huntress incident', { title: 'Huntress: Foothold & more', sourceType: 'huntress_incident', sourceRef: 'hv-1' }, 'Foothold & more', 'hv-1'],
    ['EDR detection', { title: 'Acme: Beacon', sourceType: 'edr_detection', sourceRef: 'd-1' }, 'Beacon', 'a'],
  ])('%s: the link opens that finding', async (kind, extra, name, providerId) => {
    const view = await open(extra);
    const link = screen.getByTestId(LINK);
    expect(link).toHaveTextContent(kind);
    const href = link.getAttribute('href')!;
    expect(href).toMatch(/^\/security\/edr#/);
    view.unmount();

    window.history.replaceState(null, '', href);
    render(<EdrPage />);
    await settle();
    const dialog = screen.getByRole('dialog', { name });
    expect(dialog).toHaveTextContent(providerId);
  });

  const S1 = { title: 'SentinelOne: Emotet', sourceType: 's1_threat', sourceRef: 'v-1' };
  const threat = (id: string, deviceId: string | null) => ({ ...base, id, deviceId, s1ThreatId: 'v-1', threatName: 'Emotet', status: 'active' });
  const threats = (rows: Array<Record<string, unknown>>, total = rows.length): Record<string, Handler> => ({
    '/s1/threats': (url) => {
      const p = new URL(url, 'http://x').searchParams;
      return answer({ data: p.get('orgId') === ORG ? rows : [], pagination: { total } });
    },
  });

  it.each([
    ['two findings have the id', [], [threat('t1', 'd1'), threat('t2', 'd2')], undefined],
    ['two findings have the id, and the incident names a device', ['d1'], [threat('t1', 'd1'), threat('t2', 'd2')], undefined],
    ['the finding is of another device', ['d1'], [threat('t2', 'd2')], undefined],
    ['the finding is gone', [], [], undefined],
    ['there are more findings than are read', [], [threat('t1', null)], 5000],
  ])('says that it is not certain, and links to the list, when %s', async (_name, affectedDevices, rows, total) => {
    const view = await open({ ...S1, affectedDevices }, threats(rows, total));
    expect(screen.queryByTestId(LINK)).toBeNull();
    expect(screen.getByTestId('incident-source-finding-unsure')).toHaveTextContent('It is not certain which finding this is');
    const href = screen.getByTestId('incident-source-finding-list').getAttribute('href')!;
    expect(href).not.toContain('open=');
    view.unmount();
    window.history.replaceState(null, '', href);
    fetchWithAuth.mockClear();
    render(<EdrPage />);
    await settle();
    const read = fetchWithAuth.mock.calls.map(([url]) => new URL(String(url), 'http://x')).find((url) => url.pathname === '/s1/threats')!;
    expect(Object.fromEntries(read.searchParams)).toMatchObject({ orgId: ORG, search: 'Emotet' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the device settles it when there are more findings than are read', async () => {
    await open({ ...S1, affectedDevices: ['d1'] }, threats([threat('t1', 'd1')], 5000));
    expect(screen.getByTestId(LINK).getAttribute('href')).toContain('open=t1');
  });

  it('says that it could not be looked up, with Retry', async () => {
    const routes: Record<string, Handler> = { '/s1/threats': () => answer({}, 500) };
    await open(S1, { '/s1/threats': (url) => routes['/s1/threats']!(url) });
    expect(screen.queryByTestId(LINK)).toBeNull();
    routes['/s1/threats'] = threats([threat('t1', 'd1')])['/s1/threats']!;
    fireEvent.click(screen.getByTestId('incident-source-finding-retry'));
    await settle();
    expect(screen.getByTestId(LINK)).toBeInTheDocument();
  });

  it('is named without a link for a viewer who may not read findings', async () => {
    signIn('alerts');
    await open({ title: 'SentinelOne: Emotet', sourceType: 's1_threat', sourceRef: 'v-1' });
    expect(screen.getByTestId('incident-source-finding')).toHaveTextContent('SentinelOne threat');
    expect(screen.queryByTestId(LINK)).toBeNull();
  });

  it('says where to look while another organization is chosen, for its list would refuse the link', async () => {
    show('4f2b8c1e-5a47-4d0e-9c1a-0b7e6d5f4a32');
    await open({ title: 'SentinelOne: Emotet', sourceType: 's1_threat', sourceRef: 'v-1' });
    expect(screen.queryByTestId(LINK)).toBeNull();
    expect(screen.getByTestId('incident-source-finding')).toHaveTextContent('Choose that organization at the top of the page');
    act(() => show(ORG));
    expect(await screen.findByTestId(LINK)).toBeInTheDocument();
  });

  it('is not mentioned on an incident that somebody created by hand', async () => {
    await open({ title: 'Ransom note', sourceType: null, sourceRef: null });
    expect(screen.queryByTestId('incident-source-finding')).toBeNull();
  });
});

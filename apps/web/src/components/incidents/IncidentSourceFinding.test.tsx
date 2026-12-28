/** The finding that started the incident: which one it is, and that its link opens it on the EDR page. */
import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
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

const open = async (extra: Record<string, unknown>) => {
  serve(fetchWithAuth, {
    [`/incidents/${ID}`]: () => answer({ incident: incident(extra), timeline: [], actions: [], evidence: [] }),
    '/s1/threats': list('threatName', [{ ...base, id: 'x', s1ThreatId: 'v-0', threatName: 'Emotet', status: 'active' }, { ...base, id: 't1', s1ThreatId: 'v-1', threatName: 'Emotet', status: 'active' }]),
    '/huntress/incidents': list('title', [{ ...base, id: 'h1', huntressIncidentId: 'hv-1', title: 'Foothold & more', status: 'resolved' }]),
    '/edr/detections': list('threatName', [{ ...base, id: 'd-1', provider: 'acme', providerLabel: 'Acme', threatName: 'Beacon', status: 'resolved', mitreTechniques: [], vendorDetectionId: 'a' }]),
    '/edr/status': () => answer({ data: { providers: [{ provider: 'acme', label: 'Acme', endpoints: 1, linkedEndpoints: 1, unhealthyEndpoints: 0, openDetections: 0, lastDetectionSyncAt: null }], coverage: { partial: false, notes: [] } } }),
  });
  window.history.replaceState(null, '', `/incidents/${ID}`);
  const view = render(<IncidentDetailPage incidentId={ID} />);
  await screen.findByTestId('incident-title');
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
    expect(screen.getByTestId(LINK)).toBeInTheDocument();
  });

  it('is not mentioned on an incident that somebody created by hand', async () => {
    await open({ title: 'Ransom note', sourceType: null, sourceRef: null });
    expect(screen.queryByTestId('incident-source-finding')).toBeNull();
  });
});

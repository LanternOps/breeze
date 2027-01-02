import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: [{ resource: 'alerts', action: 'write' }] } }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', orgId: 'org-1', partnerId: null } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const MONITOR = {
  id: 'm1', name: 'Disk full', description: '', kind: 'disk', enabled: true,
  condition: { operator: 'gt', value: 90, durationMinutes: 5 }, severity: 'high', cooldownMinutes: 5, autoResolve: false,
  responses: [], deliveryMode: 'none', deliveryChannelIds: [], escalationPolicyId: null, recurrenceThreshold: null,
  recurrenceWindowHours: null, recurrenceActions: [], pauseResponsesOnEscalation: true, aiAgentId: null,
  orgId: 'org-1', partnerId: null, attachments: [],
};
let devices: () => Promise<Response>;
let rails: () => Promise<Response>;

beforeEach(() => {
  devices = async () => json({ devices: [{ id: 'dev-1', hostname: 'HOST-1' }] });
  rails = async () => json({ data: [] });
  request.mockReset();
  request.mockImplementation(async (url: string) => {
    if (url === '/monitor-definitions/m1') return json({ data: MONITOR });
    if (url === '/devices') return devices();
    if (url.startsWith('/alerts/delivery/rails')) return rails();
    return json({ data: [] });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function open() {
  render(<MonitorEditor monitorId="m1" />);
  await screen.findByTestId('monitor-editor-name');
}
const deviceSelect = () => screen.getByTestId('monitor-editor-test-device');

describe('MonitorEditor: the devices offered for a test', () => {
  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve(json({}, 500))],
  ])('%s is said beside the choice, and Retry fills it', async (_name, fail) => {
    devices = fail;
    await open();
    fireEvent.click(screen.getByTestId('monitor-editor-test-open'));
    expect(await screen.findByText('The devices could not be loaded.')).toBeInTheDocument();

    devices = async () => json({ devices: [{ id: 'dev-1', hostname: 'HOST-1' }] });
    fireEvent.click(screen.getByTestId('monitor-editor-test-devices-retry'));
    await waitFor(() => expect(deviceSelect()).toHaveTextContent('HOST-1'));
    expect(screen.queryByText('The devices could not be loaded.')).toBeNull();
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    devices = async () => json({ error: 'Forbidden' }, 403);
    await open();
    fireEvent.click(screen.getByTestId('monitor-editor-test-open'));
    expect(await screen.findByTestId('monitor-editor-test-devices-failed')).toHaveTextContent("You don't have permission to view this.");
    expect(screen.queryByTestId('monitor-editor-test-devices-retry')).toBeNull();
  });
});

describe('MonitorEditor: channels and escalation policies', () => {
  it('a refusal says once that access is missing and offers no Retry', async () => {
    rails = async () => json({ error: 'Forbidden' }, 403);
    await open();
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByText('Could not load delivery settings.')).toBeNull();
    expect(screen.queryByTestId('monitor-editor-delivery-rail-0-retry')).toBeNull();
    expect(screen.queryByTestId('monitor-editor-delivery-rail-1-retry')).toBeNull();
  });

  it('a fault keeps its Retry, which reads only the list that failed', async () => {
    rails = async () => json({}, 500);
    await open();
    const retry = await screen.findByTestId('monitor-editor-delivery-rail-1-retry');
    rails = async () => json({ data: [] });
    request.mockClear();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('monitor-editor-delivery-rail-1-retry')).toBeNull());
    expect(request.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining('rail=escalation')]);
    expect(screen.getByTestId('monitor-editor-delivery-rail-0-retry')).toBeInTheDocument();
  });
});

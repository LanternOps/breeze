import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listWispConcerns: vi.fn(),
  snoozeWispConcern: vi.fn(),
  dismissWispConcern: vi.fn(),
  resolveWispConcern: vi.fn(),
  feedbackWispConcern: vi.fn(),
}));
const wire = vi.hoisted(() => ({ needsYouCount: null as unknown }));
// The panel reads through loadWispConcerns (concerns + the server's count, #12946); these cases drive the list.
vi.mock('../../lib/wispConcernsApi', () => ({
  ...api,
  loadWispConcerns: async (...a: unknown[]) => ({ concerns: await api.listWispConcerns(...a), needsYouCount: wire.needsYouCount }),
}));
vi.mock('../wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('@/stores/aiStore', () => ({ useAiStore: (sel: (s: unknown) => unknown) => sel({ wisp: null }) }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => toast);
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
const viewer = vi.hoisted(() => ({ canWrite: true, scope: 'organization' as string }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => r === 'ai_agents' && a === 'write' && viewer.canWrite }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: viewer.scope, orgId: null, partnerId: null } }),
}));
const tierMock = vi.hoisted(() => ({ discoverReauthTier: vi.fn() }));
vi.mock('@/lib/reauthTier', async (importOriginal) => ({ ...(await importOriginal<object>()), discoverReauthTier: tierMock.discoverReauthTier }));
const mint = vi.hoisted(() => ({ mintStepUpGrant: vi.fn() }));
vi.mock('@/lib/mfaStepUp', async (importOriginal) => ({ ...(await importOriginal<object>()), mintStepUpGrant: mint.mintStepUpGrant }));

import { fetchWithAuth } from '../../stores/auth';
import { WispConcernsPanel } from './WispConcernsPanel';
import ackFixture from '../../lib/__fixtures__/wispTrust/acknowledge-200.json';
import suspensionsFixture from '../../lib/__fixtures__/wispTrust/suspensions-page-1.json';

// #12956 W03b item 4: an attempt Wisp could not confirm is acknowledged from
// its concern card too, through the same step-up acknowledge flow.

const fetchMock = vi.mocked(fetchWithAuth);
const ORG = '11111111-1111-4111-8111-111111111111';
const INT1 = '0b7c4b0e-6f7e-4a52-9d55-2f1f1b0a9c01';
const OTHER = '99999999-9999-4999-8999-999999999999';
const LABEL = 'Restart service "Spooler" on KIOSK-01';
const ADVERSE_AT = '2026-12-02T21:24:44.563768Z';
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;

const concern = (extra: Record<string, unknown> = {}) => ({
  id: 'a', partnerId: 'p', orgId: ORG, subject: { kind: 'ticket', id: 'ta' }, summary: 'Summary a',
  severity: 'high', status: 'open', evidence: {}, outcome: null, signature: null, childConcernIds: [],
  approvalIntentId: null, createdAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  updatedAt: '2026-10-01T00:00:00Z', resolvedAt: null, ...extra,
});
const proposal = (attempt: unknown) => ({
  intentId: INT1, state: 'not_run', actionName: 'manage_services', targetSummary: 'Restart Spooler', actionLabel: LABEL,
  decidedBy: 'policy', refusal: null, at: '2026-12-01T08:00:00.000Z', verification: null, notRun: 'unconfirmed', attempt,
});
let suspensions: () => Response;
const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  viewer.canWrite = true;
  viewer.scope = 'organization';
  window.location.hash = '';
  tierMock.discoverReauthTier.mockResolvedValue('totp');
  mint.mintStepUpGrant.mockResolvedValue('grant-1');
  suspensions = () => json(200, { data: { items: [{ intentId: INT1, opKey: 'manage_services:restart', kind: 'unconfirmed', adverseAt: ADVERSE_AT, deviceName: 'KIOSK-01' }], next: null } });
  fetchMock.mockImplementation((async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json(200, { ...ackFixture.body, data: { ...ackFixture.body.data, acknowledged: [INT1] } });
    if (String(url).startsWith('/ai/agents/wisp-trust/suspensions')) return suspensions();
    throw new Error(`unexpected ${String(url)}`);
  }) as unknown as typeof fetchWithAuth);
});

const mount = async (attempt: unknown = { phase: 'unconfirmed', reason: null }) => {
  api.listWispConcerns.mockResolvedValue([concern({ proposal: proposal(attempt) })]);
  render(<WispConcernsPanel grantId="g1" threadId="t1" />);
  await screen.findAllByTestId('wisp-concern-row');
};

describe('WispConcernsPanel: acknowledging an unconfirmed attempt from its card', () => {
  it('offers Acknowledge only on an unconfirmed attempt', async () => {
    await mount({ phase: 'sent', reason: null });
    expect(screen.queryByTestId('wisp-concern-ack-a')).toBeNull();
  });

  it('is not offered to a viewer who cannot acknowledge (no ai_agents:write, or a system session)', async () => {
    viewer.canWrite = false;
    await mount();
    expect(screen.queryByTestId('wisp-concern-ack-a')).toBeNull();
    cleanup();
    viewer.canWrite = true;
    viewer.scope = 'system';
    await mount();
    expect(screen.queryByTestId('wisp-concern-ack-a')).toBeNull();
  });

  it('reads the attempt off the suspension list, asks for the step-up with kind unconfirmed and the time as shown, then posts it', async () => {
    await mount();
    fireEvent.click(screen.getByTestId('wisp-concern-ack-a'));
    await screen.findByTestId('wisp-trust-ack-code');
    fireEvent.change(screen.getByTestId('wisp-trust-ack-reason'), { target: { value: 'Checked the device by hand' } });
    fireEvent.change(screen.getByTestId('wisp-trust-ack-code'), { target: { value: '123456' } });
    await act(async () => { fireEvent.click(screen.getByTestId('wisp-trust-ack-confirm')); });

    const shown = [{ intentId: INT1, kind: 'unconfirmed', adverseAt: ADVERSE_AT }];
    expect(mint.mintStepUpGrant).toHaveBeenCalledWith({
      operation: 'wisp_acknowledge_failures',
      resource: { orgId: ORG, opKey: 'manage_services:restart', attempts: shown, reason: 'Checked the device by hand' },
      reauth: { method: 'totp', code: '123456' },
    });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]![0]).toBe('/ai/agents/wisp-trust/acknowledge');
    expect(JSON.parse(String((posts()[0]![1] as RequestInit).body))).toEqual({
      orgId: ORG, opKey: 'manage_services:restart', attempts: shown, reason: 'Checked the device by hand', stepUpGrantId: 'grant-1',
    });
    // The card re-reads: what the server holds is what is shown.
    await waitFor(() => expect(api.listWispConcerns.mock.calls.length).toBeGreaterThan(1));
  });

  it('finds the attempt on a later page of the list', async () => {
    let page = 0;
    suspensions = () => {
      page += 1;
      return page === 1
        ? json(200, { data: { items: suspensionsFixture.body.data.items.slice(0, 2), next: { adverseAt: ADVERSE_AT, intentId: OTHER } } })
        : json(200, { data: { items: [{ intentId: INT1, opKey: 'manage_services:restart', kind: 'unconfirmed', adverseAt: ADVERSE_AT, deviceName: 'KIOSK-01' }], next: null } });
    };
    await mount();
    fireEvent.click(screen.getByTestId('wisp-concern-ack-a'));
    await screen.findByTestId('wisp-trust-ack-code');
    expect(screen.getByTestId(`wisp-trust-ack-attempt-${INT1}`)).toBeInTheDocument();
  });

  it('an attempt that is no longer waiting says so and opens nothing', async () => {
    suspensions = () => json(200, { data: { items: [], next: null } });
    await mount();
    fireEvent.click(screen.getByTestId('wisp-concern-ack-a'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalled());
    expect(toast.showToast.mock.calls[0]![0].message).toMatch(/no longer waiting/i);
    expect(screen.queryByTestId('wisp-trust-ack-dialog')).toBeNull();
  });

  it('a list that cannot be read says so and opens nothing', async () => {
    suspensions = () => json(500, { error: 'x' });
    await mount();
    fireEvent.click(screen.getByTestId('wisp-concern-ack-a'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalled());
    expect(toast.showToast.mock.calls[0]![0].type).toBe('error');
    expect(screen.queryByTestId('wisp-trust-ack-dialog')).toBeNull();
  });
});

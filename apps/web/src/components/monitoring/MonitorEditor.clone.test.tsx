import '@/lib/i18n';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';

const h = vi.hoisted(() => ({ canManagePartnerWide: true }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({
    user: { canManagePartnerWide: h.canManagePartnerWide, permissions: [{ resource: 'alerts', action: 'write' }] },
  }),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string | null }) => unknown) => selector({ currentOrgId: 'org-now' }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
}));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: true, defaultOwnerScope: 'partner' }),
}));

const SOURCE = '11111111-2222-4333-8444-555555555555';
const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const stored = {
  id: SOURCE, name: 'CPU on servers', description: 'For the servers', kind: 'cpu', enabled: true, orgId: 'org-source', partnerId: null,
  builtinKey: 'cpu-high', condition: { operator: 'gt', value: 91, durationMinutes: 7 }, severity: 'critical',
  cooldownMinutes: 45, autoResolve: true, rearmMode: 'after_delay', rearmDelayMinutes: 12, autoResolveConditions: null, responses: [],
  deliveryMode: 'inherit', deliveryChannelIds: [], escalationPolicyId: null, recurrenceThreshold: 3, recurrenceWindowHours: 48,
  recurrenceActions: [], pauseResponsesOnEscalation: false, aiAgentId: null, psaBoardId: null,
  attachments: [{ id: 'att-1', configPolicyId: 'pol-1', policyName: 'Servers', enabled: true, overrides: null }],
};
let source: Record<string, unknown>;
let sourceStatus: number;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')
  .map(([url, init]) => ({ url, method: init!.method, body: JSON.parse(String(init!.body)) as Record<string, unknown> }));

beforeEach(() => {
  h.canManagePartnerWide = true;
  source = { ...stored };
  sourceStatus = 200;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (input.startsWith('/monitor-definitions/kinds')) return json({ data: [] });
    if (init?.method === 'POST') return json({ data: { id: 'new-monitor' } }, 201);
    if (input === `/monitor-definitions/${SOURCE}`) return json({ data: source }, sourceStatus);
    return json({ data: [], inherited: [] });
  });
  window.history.replaceState(null, '', `/alerts/monitors/new#clone=${SOURCE}`);
});
afterEach(() => { cleanup(); window.history.replaceState(null, '', '/'); });

const open = async () => {
  render(<MonitorEditor />);
  await waitFor(() => expect(screen.getByTestId('monitor-editor-name')).toHaveValue(`Copy of ${String(source.name).slice(0, 192)}`));
};
const save = async () => {
  fireEvent.click(screen.getByTestId('monitor-editor-save'));
  await waitFor(() => expect(posts()).toHaveLength(1));
  return posts()[0]!;
};

describe('MonitorEditor: a new monitor that starts as a copy (#12242)', () => {
  it('writes nothing until Save, then creates one with the values of the original, for its organization, attached to nothing', async () => {
    await open();
    expect(posts()).toEqual([]);
    const { url, method, body } = await save();
    expect([method, url]).toEqual(['POST', '/monitor-definitions']);
    expect(body).toMatchObject({
      name: 'Copy of CPU on servers', description: 'For the servers', kind: 'cpu', condition: stored.condition, severity: 'critical',
      cooldownMinutes: 45, autoResolve: true, rearmMode: 'after_delay', rearmDelayMinutes: 12, recurrenceThreshold: 3,
      recurrenceWindowHours: 48, pauseResponsesOnEscalation: false, ownerScope: 'organization', orgId: 'org-source',
    });
    for (const key of ['id', 'attachments', 'builtinKey']) expect(body).not.toHaveProperty(key);
    // No second request attaches it.
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it.each([[true, 'partner'], [false, 'organization']])('a partner-wide original, the person may manage those: %s', async (may, ownerScope) => {
    h.canManagePartnerWide = may;
    source = { ...stored, orgId: null, partnerId: 'partner-1' };
    await open();
    const { body } = await save();
    expect(body.ownerScope).toBe(ownerScope);
    expect(body).not.toHaveProperty('orgId');
  });

  it('a long name still fits', async () => {
    source = { ...stored, name: 'x'.repeat(200) };
    await open();
    expect((await save()).body.name).toHaveLength(200);
  });

  it('says so when the recovery condition cannot be taken over', async () => {
    source = { ...stored, autoResolveConditions: { type: 'metric', metric: 'cpuPercent', operator: 'lt', value: 50 } };
    await open();
    expect(screen.getByTestId('monitor-editor-clone-no-recovery')).toBeInTheDocument();
    expect((await save()).body.autoResolveConditions).toBeNull();
  });

  it.each([[404, 'monitor-editor-not-found'], [403, 'monitor-editor-no-access'], [500, 'monitor-editor-load-failed']])(
    'an original that answers %s is an error, not an empty form', async (status, testId) => {
      sourceStatus = status;
      render(<MonitorEditor />);
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
      expect(screen.queryByTestId('monitor-editor-save')).toBeNull();
      if (status !== 500) return;
      sourceStatus = 200;
      fireEvent.click(screen.getByTestId('monitor-editor-load-retry'));
      await waitFor(() => expect(screen.getByTestId('monitor-editor-name')).toHaveValue('Copy of CPU on servers'));
    });

  it('an open monitor links to its copy', async () => {
    window.history.replaceState(null, '', `/alerts/monitors/${SOURCE}`);
    render(<MonitorEditor monitorId={SOURCE} />);
    expect(await screen.findByTestId('monitor-editor-clone')).toHaveAttribute('href', `/alerts/monitors/new#clone=${SOURCE}`);
  });
});

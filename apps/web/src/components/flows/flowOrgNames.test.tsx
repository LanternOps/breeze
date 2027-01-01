/** Whose flow or script a row and a record is: by the name of the organization, which opens its record. */
import '@/lib/i18n';
import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compileFlowForm, type FlowDetailDto } from '@breeze/shared';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
const scope = vi.hoisted(() => ({ value: 'partner' }));
vi.mock('@/lib/authScope', () => {
  const claims = () => ({ scope: scope.value, partnerId: 'p1', orgId: null });
  return { getJwtClaims: claims, useJwtClaims: () => ({ status: 'resolved', claims: claims() }) };
});
vi.mock('../../stores/featuresStore', () => ({
  useFlowsGate: () => ({ enabled: true, loaded: true }),
  useFeaturesStore: (sel: (s: unknown) => unknown) => sel({ loaded: true, configOk: true, reloading: false }),
}));
const api = vi.hoisted(() => ({
  listFlows: vi.fn(), getFlow: vi.fn(), startFlowRun: vi.fn(), listFlowRuns: vi.fn(), listWebhookDeliveries: vi.fn(),
  validateFlowDraftDocument: vi.fn(), createFlowDraft: vi.fn(), updateFlowDraft: vi.fn(), disableFlow: vi.fn(), isDraftInlineFailure: () => false,
}));
vi.mock('./api', () => api);

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { FlowDeliveriesList } from './FlowDeliveriesList';
import { FlowRunsTab } from './FlowRunsTab';
import FlowsPage from './FlowsPage';
import FlowEditorPage from './editor/FlowEditorPage';

const OPENS = [{ resource: '*', action: '*' }];
const NO_ORGS = [{ resource: 'automations', action: 'read' }];
const signIn = (permissions: unknown) => useAuthStore.setState({ user: { id: 'u1', permissions } as never, preferencesUnread: false });
const flow = (over: Record<string, unknown> = {}) => ({
  id: 'f1', slug: 'nightly', name: 'Nightly', ownerScope: 'organization', orgId: 'org-1', partnerId: null, status: 'draft',
  effectiveTier: 1, triggerType: 'manual', definitionVersion: 1, updatedAt: '2026-10-20T02:00:00.000Z', ...over,
});

beforeEach(() => {
  scope.value = 'partner';
  window.history.replaceState(null, '', '/flows');
  window.localStorage.clear();
  signIn(OPENS);
  useOrgStore.setState({
    currentOrgId: null, allOrgs: true, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-1', name: 'Acme Dental', status: 'active' }, { id: 'org-2', name: 'Bolt Ltd', status: 'active' }],
  } as never);
  fetchWithAuth.mockReset().mockImplementation(async () => new Response(JSON.stringify({ data: [] })));
  api.listFlows.mockReset().mockResolvedValue({ flows: [flow(), flow({ id: 'f2', name: 'Everywhere', ownerScope: 'partner', orgId: null, partnerId: 'p1' })], total: 2 });
});

describe('the list of flows, with all organizations in view', () => {
  it('names the organization of a flow, as a link to its record, and says "Partner-wide" for a flow of all', async () => {
    render(<FlowsPage />);
    const row = within(await screen.findByTestId('flow-table-row-f1'));
    expect(row.getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1');
    const everywhere = within(screen.getByTestId('flow-table-row-f2'));
    expect(everywhere.getByTestId('scope-badge')).toHaveTextContent('Partner-wide');
    expect(everywhere.getAllByRole('link')).toHaveLength(1); // the flow itself
  });

  it('the name is no link for a person who may not open organizations', async () => {
    signIn(NO_ORGS);
    render(<FlowsPage />);
    const row = within(await screen.findByTestId('flow-table-row-f1'));
    expect(row.getByTestId('scope-badge')).toHaveTextContent('Acme Dental');
    expect(row.queryByRole('link', { name: 'Acme Dental' })).toBeNull();
  });
});

describe('the runs and the deliveries of a flow', () => {
  const run = (id: string, orgId: string) => ({
    id, flowId: 'f1', flowName: 'Nightly', orgId, definitionVersion: 1, triggerKind: 'manual', triggeredVia: 'ui', errorCode: null,
    currentStepId: null, status: 'completed', createdAt: '2026-10-20T02:00:00.000Z', startedAt: '2026-10-20T02:00:00.000Z', finishedAt: '2026-10-20T02:01:05.000Z',
  });

  it('a run leads to its organization; one that is not in the list stays as it came', async () => {
    api.listFlowRuns.mockResolvedValue({ runs: [run('r1', 'org-2'), run('r2', 'org-9')], total: 2 });
    render(<FlowRunsTab flowId="f1" ownerScope="partner" />);
    expect(within(await screen.findByTestId('flow-run-row-r1')).getByRole('link', { name: 'Bolt Ltd' })).toHaveAttribute('href', '/organizations/org-2');
    expect(screen.getByTestId('flow-run-row-r2')).toHaveTextContent('org-9');
    expect(screen.queryByRole('link', { name: 'org-9' })).toBeNull();
  });

  it('a delivery leads to its organization, and is plain text for a person of one organization', async () => {
    const delivery = {
      id: 'd1', receivedAt: '2026-10-25T03:00:00.000Z', status: 'accepted', refusalCode: null, orgId: 'org-1', runId: null,
      deliveryId: null, authMode: 'hmac', bodyBytes: 1, attempts: 1, resolverValue: null,
    };
    api.listWebhookDeliveries.mockResolvedValue({ deliveries: [delivery], identifiersHidden: false });
    const view = render(<FlowDeliveriesList flowId="f1" />);
    expect(within(await screen.findByTestId('flow-delivery-d1')).getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1');
    view.unmount();
    scope.value = 'organization';
    render(<FlowDeliveriesList flowId="f1" />);
    expect(await screen.findByTestId('flow-delivery-d1')).toHaveTextContent('Acme Dental');
    expect(screen.queryByRole('link', { name: 'Acme Dental' })).toBeNull();
  });
});

describe('the flow editor', () => {
  const open = async (over: Partial<FlowDetailDto>) => {
    const validation = { valid: true, effectiveTier: 1, issues: [], steps: [] };
    api.getFlow.mockResolvedValue({ validation, flow: { ...flow(), definition: compileFlowForm({
      name: 'Nightly', triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }], quietPeriodMinutes: 60, target: { kind: 'target', target: { type: 'all' } },
      actions: [{ type: 'run_script', scriptId: '33333333-3333-4333-8333-333333333333', whenOffline: 'queue' }], onFailure: { mode: 'stop' },
    }), webhook: null, ...over } });
    api.validateFlowDraftDocument.mockResolvedValue(validation);
    render(<FlowEditorPage flowId="f1" />);
    return screen.findByTestId('flow-editor-title');
  };

  it('says whose flow is open, and the name leads to the organization', async () => {
    const title = await open({});
    await waitFor(() => expect(within(title).getByRole('link', { name: 'Acme Dental' })).toHaveAttribute('href', '/organizations/org-1'));
  });

  it('says that a flow is for all organizations', async () => {
    const title = await open({ orgId: null, partnerId: 'p1', ownerScope: 'partner' } as never);
    expect(within(title).getByTestId('scope-badge')).toHaveTextContent('Partner-wide');
    expect(within(title).queryByRole('link')).toBeNull();
  });
});

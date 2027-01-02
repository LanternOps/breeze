import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }) }));
vi.mock('./conversionApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./conversionApi')>()),
  fetchPendingCounts: vi.fn(), fetchPolicyPreview: vi.fn(), fetchLedgerPage: vi.fn(),
}));

import { useAuthStore } from '../../../stores/auth';
import ConversionLedger from './ConversionLedger';
import ConversionPendingBanner from './ConversionPendingBanner';
import NeedsConversionPanel from './NeedsConversionPanel';
import { fetchLedgerPage, fetchPendingCounts, fetchPolicyPreview } from './conversionApi';

const signIn = (grants: string[] | undefined) =>
  useAuthStore.setState({
    user: {
      id: 'u-1', email: 'reader@example.com', name: 'Reader', canManagePartnerWide: true,
      permissions: grants?.map((grant) => ({ resource: grant.split(':')[0]!, action: grant.split(':')[1]! })),
    } as never,
  });

const item = { sourceTable: 'config_policy_alert_rules', name: 'CPU > 80', proposed: [], notes: [], openAlerts: 0 };

beforeEach(() => {
  localStorage.clear();
  vi.mocked(fetchPendingCounts).mockResolvedValue({ policies: 3, rows: 12, unconvertible: [], sweep: null } as never);
  vi.mocked(fetchPolicyPreview).mockResolvedValue({
    policyId: 'pol-1', previewHash: 'hash-1', inheritanceMode: 'replace', equivalence: { devicesChecked: 12, deltas: [] },
    items: [{ ...item, sourceId: 'yes', outcome: 'convertible' }, { ...item, sourceId: 'no', name: 'Own rule', outcome: 'unconvertible', reason: 'unconvertible:custom_condition' }],
  } as never);
  vi.mocked(fetchLedgerPage).mockResolvedValue({
    items: [{ id: 'c1', sourceTable: 'network_monitors', sourceId: 's1', sourceName: 'Ping', policyId: null, convertedBy: null, convertedAt: '2026-09-19T00:00:00Z', revertedAt: null, revertable: true, outputs: [] }],
    nextCursor: null,
  } as never);
});

const showAll = (readOnly?: boolean) => render(
  <>
    <ConversionPendingBanner orgId={null} onReview={vi.fn()} />
    <NeedsConversionPanel policyId="pol-1" hasLegacyRows readOnly={readOnly} onChanged={vi.fn()} />
    <ConversionLedger readOnly={readOnly} />
  </>,
);
const WRITES = ['conversion-convert-everything', 'conversion-convert-all', 'conversion-retire-no', 'ledger-undo-c1'];

describe('the conversion notices ask for alerts:write', () => {
  it.each([
    ['without it', ['alerts:read', 'alerts:acknowledge', 'devices:write']],
    ['while the permissions are not known', undefined],
  ])('%s they are read, and offer nothing that the server refuses', async (_name, grants) => {
    signIn(grants);
    showAll();
    expect(await screen.findByText('Own rule')).toBeInTheDocument();
    expect(await screen.findByText(/Ping/)).toBeInTheDocument();
    expect(await screen.findByTestId('conversion-pending-review')).toBeEnabled();
    for (const id of WRITES) expect(screen.queryByTestId(id), id).toBeNull();
  });

  it('with it, on a policy the person may not change, the lists are read and have no button', async () => {
    signIn(['alerts:read', 'alerts:write']);
    showAll(true);
    expect(await screen.findByText('Own rule')).toBeInTheDocument();
    expect(await screen.findByText(/Ping/)).toBeInTheDocument();
    for (const id of ['needs-conversion-panel', 'conversion-ledger']) {
      expect(screen.getByTestId(id).querySelectorAll('button'), id).toHaveLength(0);
    }
  });

  it('with it all four are there, also when the permissions come late', async () => {
    signIn(undefined);
    showAll();
    await screen.findByText('Own rule');
    await screen.findByText(/Ping/);
    act(() => signIn(['alerts:write']));
    for (const id of WRITES) expect(await screen.findByTestId(id), id).toBeEnabled();
  });
});

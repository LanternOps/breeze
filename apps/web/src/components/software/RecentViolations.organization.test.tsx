import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

import { useOrgStore } from '../../stores/orgStore';
import RecentViolations, { type ViolationRow } from './RecentViolations';

const row = (id: string, policyId: string, orgId?: string): ViolationRow => ({
  device: { id, hostname: 'FRONTDESK-01', ...(orgId && { orgId }) },
  compliance: { policyId, lastChecked: '2026-03-01T12:00:00.000Z' },
});
const POLICIES: Record<string, { name: string; orgId: string | null }> = { own: { name: 'No games', orgId: 'org-2' }, wide: { name: 'No toolbars', orgId: null } };
const show = (all: boolean, rows: ViolationRow[]) => {
  useOrgStore.setState({
    organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }] as never, organizationsLoaded: true,
    allOrgs: all, currentOrgId: all ? null : 'org-2', error: null,
  });
  render(
    <RecentViolations
      violations={{ rows, limit: 100, loading: false, failed: false, complete: true, allCapped: false, read: vi.fn(), loadMore: vi.fn(), loadAll: vi.fn() }}
      policyOf={(id) => POLICIES[id]}
      policiesRead
      notShown={() => false}
      openingKey={null}
      policy={null}
      policyChoices={[]}
      onChoosePolicy={() => {}}
    />,
  );
};
const before = useOrgStore.getState();
afterEach(() => useOrgStore.setState(before, true));
const rowOf = (policyId: string, id: string) => screen.getByTestId(`violation-row-${policyId}-${id}`);

describe('whose device a violation is on', () => {
  it('is the customer of the policy, where the policy is for one customer', () => {
    show(true, [row('d1', 'own')]);
    expect(rowOf('own', 'd1')).toHaveTextContent('Contoso');
  });

  it('is the organization of the device, where the answer holds it', () => {
    show(true, [row('d1', 'wide', 'org-1'), row('d2', 'wide', 'org-2')]);
    expect(rowOf('wide', 'd1')).toHaveTextContent('Northwind');
    expect(rowOf('wide', 'd2')).toHaveTextContent('Contoso');
  });

  it('is not guessed for a policy of every customer', () => {
    show(true, [row('d1', 'wide')]);
    expect(rowOf('wide', 'd1')).not.toHaveTextContent(/Northwind|Contoso/);
  });

  it('is not said with one organization', () => {
    show(false, [row('d1', 'own')]);
    expect(rowOf('own', 'd1')).not.toHaveTextContent('Contoso');
  });
});

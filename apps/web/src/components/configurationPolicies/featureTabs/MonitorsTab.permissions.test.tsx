import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const h = vi.hoisted(() => ({ granted: new Set<string>(), partnerWide: undefined as boolean | undefined, siteLimit: 'none' }));
vi.mock('@/lib/siteLimit', () => ({ useSiteLimit: () => h.siteLimit }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
}));
vi.mock('../../monitoring/conversion/ConversionLedger', () => ({ default: () => null }));
vi.mock('../../monitoring/conversion/NeedsConversionPanel', () => ({ default: () => null }));
vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({ save: vi.fn(), remove: vi.fn(), saving: false, error: null, clearError: vi.fn() }),
}));
vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (read: (state: unknown) => unknown) => read({ user: { canManagePartnerWide: h.partnerWide } }),
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1', name: 'High CPU', kind: 'cpu', severity: 'warning', enabled: true, orgId: null }] }))),
}));

import MonitorsTab from './MonitorsTab';
import { FeatureReadOnlyContext } from './featureEditing';

const show = async (orgId?: string | null) => {
  render(<MonitorsTab orgId={orgId} policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
  await screen.findByRole('option', { name: /High CPU/ });
};

beforeEach(() => {
  h.granted.clear();
  h.partnerWide = undefined;
  h.siteLimit = 'none';
});

it('offers no new monitor to a person who may change the policy but no monitor', async () => {
  h.granted.add('devices:write').add('alerts:read');
  await show();
  expect(screen.queryByTestId('monitors-tab-create')).toBeNull();
  expect(screen.getByTestId('monitors-tab-attach-select')).toBeEnabled();
});

it('offers it with alerts:write', async () => {
  h.granted.add('alerts:write');
  await show();
  expect(screen.getByTestId('monitors-tab-create')).toHaveAttribute('href', '/alerts/monitors/new#policy=policy-1');
});

it.each([
  ['a policy for all organizations, by a person without all of them', null, false, false],
  ['a policy for all organizations, by a person with all of them', null, true, true],
  ['the policy of one organization, by a person without all of them', 'org-1', false, true],
])('offers a new monitor where the policy would take it: %s', async (_name, orgId, partnerWide, offered) => {
  h.granted.add('alerts:write');
  h.partnerWide = partnerWide;
  await show(orgId);
  expect(screen.queryAllByTestId('monitors-tab-create')).toHaveLength(offered ? 1 : 0);
});

it.each([
  ['limited', false],
  // Not read yet, or not readable: the server decides.
  ['unknown', true],
])('a person whose limit to some sites is "%s": offered is %s', async (limit, offered) => {
  h.granted.add('alerts:write');
  h.siteLimit = limit;
  await show('org-1');
  expect(screen.queryAllByTestId('monitors-tab-create')).toHaveLength(offered ? 1 : 0);
  expect(screen.getByTestId('monitors-tab-attach-select')).toBeEnabled();
});

it.each([
  ['alerts:read', 1],
  // Both reads would be refused.
  ['devices:read', 0],
])('a reader of the policy with %s sees %i list of what waits for conversion', async (grant, lists) => {
  h.granted.add(grant);
  render(
    <FeatureReadOnlyContext.Provider value>
      <MonitorsTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />
    </FeatureReadOnlyContext.Provider>,
  );
  await screen.findByRole('option', { name: /High CPU/ });
  expect(screen.queryAllByTestId('monitors-tab-conversion-reading')).toHaveLength(lists);
});

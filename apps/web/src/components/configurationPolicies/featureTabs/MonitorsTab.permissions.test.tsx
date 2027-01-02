import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const h = vi.hoisted(() => ({ granted: new Set<string>() }));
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
  fetchWithAuth: vi.fn(async () => new Response(JSON.stringify({ data: [{ id: 'm1', name: 'High CPU', kind: 'cpu', severity: 'warning', enabled: true }] }))),
}));

import MonitorsTab from './MonitorsTab';

const show = async () => {
  render(<MonitorsTab policyId="policy-1" existingLink={undefined} linkedPolicyId={null} onLinkChanged={vi.fn()} />);
  await screen.findByRole('option', { name: /High CPU/ });
};

beforeEach(() => h.granted.clear());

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

import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: vi.fn().mockResolvedValue({ data: [] }),
  }),
}));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import PeripheralPoliciesList from './PeripheralPoliciesList';

describe('PeripheralPoliciesList filter selects accessible name (#7156)', () => {
  it('gives the class/action/status filter selects a real accessible name', async () => {
    render(<PeripheralPoliciesList />);
    expect(await screen.findByRole('combobox', { name: 'Device class' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Action' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });
});

describe('PeripheralPoliciesList permission', () => {
  const signIn = (resource: string, action: string) =>
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource, action }] } } as never);
  const serve = (rows: unknown[]) => vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    new Response(JSON.stringify({ data: String(url).endsWith(`/${policy.id}`) ? rows[0] : rows }), { status: 200 }));
  const policy = { id: '11111111-1111-4111-8111-111111111111', orgId: 'o1', name: 'Block sticks', deviceClass: 'storage', action: 'block', isActive: true };

  it('offers a viewer neither to create nor to change a policy', async () => {
    signIn('devices', 'read');
    serve([]);
    const first = render(<PeripheralPoliciesList />);
    await screen.findByTestId('peripheral-policies-none');
    expect(screen.queryByTestId('peripheral-policies-none-create')).toBeNull();
    expect(screen.queryByTestId('peripheral-policies-create')).toBeNull();
    first.unmount();

    serve([policy]);
    render(<PeripheralPoliciesList />);
    fireEvent.click(await screen.findByText('Block sticks'));
    expect(screen.queryByRole('heading', { name: /Peripheral Policy/ })).toBeNull();
  });

  it('offers both with organizations:write', async () => {
    signIn('organizations', 'write');
    serve([policy]);
    render(<PeripheralPoliciesList />);
    expect(screen.getByTestId('peripheral-policies-create')).toBeInTheDocument();
    fireEvent.click(await screen.findByText('Block sticks'));
    expect(await screen.findByRole('heading', { name: /Peripheral Policy/ })).toBeInTheDocument();
  });
});

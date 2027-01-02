import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupDashboard from './BackupDashboard';
import { asksBeforeLeaving } from '../settings/unsavedFormsFixture';
import { fetchWithAuth } from '../../stores/auth';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });

vi.mock('@/hooks/useOrgScope', () => {
  const scope = () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-1', org: null, error: null });
  return { useOrgScope: scope, getOrgScope: scope };
});
vi.mock('./BackupHealthOverview', () => ({ default: () => null }));
vi.mock('./SLADashboard', () => ({ default: () => <p>The SLA tab</p> }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

const json = (payload: unknown): Response => ({ ok: true, status: 200, statusText: '', json: async () => payload }) as unknown as Response;
const path = () => screen.findByLabelText('Vault Path');

describe('BackupDashboard: a vault form with unsaved text', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    window.location.hash = '#sla';
    window.location.hash = '#vault';
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.mocked(fetchWithAuth).mockImplementation(async (input) => json(String(input).includes('/devices/options')
      ? { data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } }
      : { data: [] }));
    render(<BackupDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add Vault' }, { timeout: 10_000 }));
    await path();
  });
  const type = async () => fireEvent.change(await path(), { target: { value: 'D:\\typed' } });

  it('asks before the page is left or read again, only while there is text', async () => {
    expect(asksBeforeLeaving()).toBe(false);
    await type();
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.change(await path(), { target: { value: '' } });
    expect(asksBeforeLeaving()).toBe(false);
  }, 20_000);

  const ways: [string, () => void][] = [
    ['Back', () => window.history.back()],
    ['the address of another tab', () => { window.location.hash = '#sla'; }],
    ['another tab', () => { fireEvent.click(screen.getByTestId('backup-tab-sla')); }],
  ];
  it.each(ways)('asks before %s drops it, and keeps it on Cancel', async (_name, leave) => {
    await type();
    act(leave);
    expect(await screen.findByTestId('settings-discard-dialog')).toBeTruthy();
    expect(await path()).toHaveValue('D:\\typed');
    expect(window.location.hash).toMatch(/^#vault/);
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(await path()).toHaveValue('D:\\typed');
  }, 20_000);

  it.each(ways)('goes on with %s after Discard', async (_name, leave) => {
    await type();
    act(leave);
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(await screen.findByText('The SLA tab')).toBeTruthy();
    expect(window.location.hash).toBe('#sla');
  }, 20_000);
});

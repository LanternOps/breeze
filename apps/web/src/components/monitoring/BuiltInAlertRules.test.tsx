import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { alertsPerson } from './ruleListTestKit';
import { showToast } from '../shared/Toast';
import BuiltInAlertRules from './BuiltInAlertRules';

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body), headers: new Headers() }) as unknown as Response;

function rule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rule-patch', name: 'Patch job failures', orgId: 'org-1', partnerId: null,
    isActive: true, systemManaged: true, managedByMonitorId: null, ...overrides,
  };
}

describe('BuiltInAlertRules (#7626)', () => {
  beforeEach(() => {
    window.location.hash = '';
    useAuthStore.setState(alertsPerson());
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Acme Dental' }] } as never);
    vi.mocked(fetchWithAuth).mockReset();
    vi.mocked(showToast).mockReset();
  });

  it('lists only built-in rules, scoped to the current org when one is selected', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [rule()] }));
    render(<BuiltInAlertRules orgId="org-1" />);
    await screen.findByTestId('builtin-rules-table-row-rule-patch');
    expect(fetchWithAuth).toHaveBeenCalledWith('/alerts/rules?limit=100&systemManaged=true&orgId=org-1');
    expect(screen.getByTestId('builtin-rules-table-row-rule-patch').textContent).toContain('Acme Dental');
  });

  it('defends against a non-built-in row slipping into the response', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [
      rule(),
      rule({ id: 'rule-custom', name: 'High CPU', systemManaged: false }),
    ] }));
    render(<BuiltInAlertRules />);
    await screen.findByTestId('builtin-rules-table-row-rule-patch');
    expect(fetchWithAuth).toHaveBeenCalledWith('/alerts/rules?limit=100&systemManaged=true');
    expect(screen.queryByTestId('builtin-rules-table-row-rule-custom')).toBeNull();
  });

  it('switches a rule off through PATCH /active and shows the new state', async () => {
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(json({ data: [rule()] }))
      .mockResolvedValueOnce(json({ ...rule(), isActive: false }));
    render(<BuiltInAlertRules />);
    const toggle = within(await screen.findByTestId('builtin-rules-table-row-rule-patch')).getByRole('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/alerts/rules/rule-patch/active', {
      method: 'PATCH',
      body: JSON.stringify({ isActive: false }),
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('keeps the old state and surfaces the failure when the API refuses', async () => {
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(json({ data: [rule()] }))
      .mockResolvedValueOnce(json({ error: 'MFA required' }, 403));
    render(<BuiltInAlertRules />);
    const toggle = within(await screen.findByTestId('builtin-rules-table-row-rule-patch')).getByRole('switch');

    fireEvent.click(toggle);

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('walks every page so no rule past the API page cap is left unswitchable', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => rule({ id: `r-${i}` }));
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(json({ data: page1, pagination: { page: 1, limit: 100, total: 101 } }))
      .mockResolvedValueOnce(json({ data: [rule({ id: 'r-100' })], pagination: { page: 2, limit: 100, total: 101 } }));
    render(<BuiltInAlertRules />);
    fireEvent.click(await screen.findByTestId('builtin-rules-pager-page-3'));
    await screen.findByTestId('builtin-rules-table-row-r-100');
    expect(fetchWithAuth).toHaveBeenNthCalledWith(2, '/alerts/rules?limit=100&systemManaged=true&page=2');
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('labels policy and compliance rules by what they are about, not their machine names', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [
      rule({ id: 'r-pol', name: 'policy-violation:5d4c', systemSource: 'policy-evaluation', systemSubject: 'Baseline security' }),
      rule({ id: 'r-cc', name: 'config-compliance:x:y', systemSource: 'config-policy-compliance', systemSubject: 'BitLocker on' }),
    ] }));
    render(<BuiltInAlertRules />);
    const pol = await screen.findByTestId('builtin-rules-table-row-r-pol');
    expect(pol.textContent).toContain('Policy violations: Baseline security');
    expect(pol.textContent).not.toContain('policy-violation:');
    expect(screen.getByTestId('builtin-rules-table-row-r-cc').textContent).toContain('Configuration compliance: BitLocker on');
  });

  it('drops the previous org\'s rows when the refetch for a new org fails', async () => {
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(json({ data: [rule()] }))
      .mockResolvedValueOnce(json({ error: 'boom' }, 500));
    const { rerender } = render(<BuiltInAlertRules orgId="org-1" />);
    await screen.findByTestId('builtin-rules-table-row-rule-patch');

    rerender(<BuiltInAlertRules orgId="org-2" />);

    await screen.findByText('Failed to load built-in alerts');
    expect(screen.queryByTestId('builtin-rules-table-row-rule-patch')).toBeNull();
  });

  it('renders nothing when there are no built-in rules yet', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [] }));
    const { container } = render(<BuiltInAlertRules />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(container.querySelector('[data-testid="builtin-alert-rules"]')).toBeNull();
  });
});

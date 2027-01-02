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
import LegacyRulesTable from './LegacyRulesTable';

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(body), headers: new Headers() }) as unknown as Response;

function rule(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rule-1', name: 'High CPU', templateId: 't-1', templateName: 'CPU template',
    targetType: 'org', targetId: 'org-1', orgId: 'org-1', partnerId: null, isActive: true,
    managedByMonitorId: null, convertedToMonitorId: null, systemManaged: false,
    ...overrides,
  };
}

describe('LegacyRulesTable (#7206)', () => {
  beforeEach(() => {
    window.location.hash = '';
    useAuthStore.setState(alertsPerson());
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
    vi.mocked(fetchWithAuth).mockReset();
  });

  it('asks the API for the needs-conversion set', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [rule()] }));
    render(<LegacyRulesTable />);
    await screen.findByTestId('legacy-alert-rules-table-row-rule-1');
    expect(fetchWithAuth).toHaveBeenCalledWith('/alerts/rules?limit=100&needsConversion=true&page=1');
  });

  it.each([
    ['all', 'All devices'], ['org', 'Organization'], ['site', 'Site'], ['group', 'Device group'], ['device', 'Device'], ['later', 'later'],
  ])('says whose rule it is and what target "%s" means', async (targetType, label) => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [rule({ targetType })] }));
    render(<LegacyRulesTable />);
    const cells = within(await screen.findByTestId('legacy-alert-rules-table-row-rule-1')).getAllByRole('cell');
    expect(cells[2]).toHaveTextContent(new RegExp(`^${label}$`));
    expect(cells[3]).toHaveTextContent('Contoso');
  });

  it('never offers Convert on a built-in system anchor rule or a monitor-managed rule', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [
      rule(),
      rule({ id: 'rule-anchor', name: 'Reboot pending too long', templateName: 'Reboot pending too long', systemManaged: true }),
      rule({ id: 'rule-managed', managedByMonitorId: 'monitor-1' }),
    ] }));
    render(<LegacyRulesTable />);
    await screen.findByTestId('legacy-alert-rules-table-row-rule-1');
    expect(screen.queryByTestId('legacy-alert-rules-table-row-rule-anchor')).toBeNull();
    expect(screen.queryAllByTestId('legacy-rules-convert-rule-anchor')).toHaveLength(0);
    expect(screen.queryByTestId('legacy-alert-rules-table-row-rule-managed')).toBeNull();
  });

  it('shows the system-managed explanation, not "not found", when the API refuses a built-in rule', async () => {
    vi.mocked(fetchWithAuth)
      .mockResolvedValueOnce(json({ data: [rule()] }))
      .mockResolvedValueOnce(json({
        error: 'System-managed rule — it keeps alerting on its own and needs no conversion',
        code: 'RULE_SYSTEM_MANAGED',
      }, 409));
    render(<LegacyRulesTable />);
    fireEvent.click(within(await screen.findByTestId('legacy-alert-rules-table-row-rule-1')).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('legacy-alert-rules-table-row-rule-1').textContent)
      .toContain('System-managed rule. Breeze raises this alert itself, so there is nothing to convert.'));
  });

  it('words the empty state as standalone rules so it cannot contradict a non-empty policies list (#6888)', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(json({ data: [] }));
    render(<LegacyRulesTable />);
    expect(await screen.findByText(/standalone/i)).toBeTruthy();
    expect(screen.queryByText('No legacy rules.')).toBeNull();
  });

  it('lists the rules of every page (#14905)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      const ids = Array.from({ length: 130 }, (_, i) => rule({ id: `rule-${i + 1}` }));
      return json({ data: ids.slice((page - 1) * 100, page * 100), pagination: { page, limit: 100, total: 130 } });
    });
    render(<LegacyRulesTable />);
    expect(await screen.findByTestId('legacy-alert-rules-table-row-rule-1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('legacy-alert-rules-pager-page-3'));
    expect(await screen.findByTestId('legacy-alert-rules-table-row-rule-130')).toBeTruthy();
  });

  it('shows an error with Retry, not a short list, when a later page fails (#14905)', async () => {
    const full = Array.from({ length: 100 }, (_, i) => rule({ id: `rule-${i + 1}` }));
    let failing = true;
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      if (!url.includes('page=2')) return json({ data: full, pagination: { total: 101 } });
      return failing ? json({}, 500) : json({ data: [rule({ id: 'rule-101' })], pagination: { total: 101 } });
    });
    render(<LegacyRulesTable />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByTestId('legacy-alert-rules-table-row-rule-1')).toBeNull();
    failing = false;
    fireEvent.click(retry);
    fireEvent.click(await screen.findByTestId('legacy-alert-rules-pager-page-3'));
    expect(await screen.findByTestId('legacy-alert-rules-table-row-rule-101')).toBeTruthy();
  });

  it('says so when the walk stops at its upper bound (#14905)', async () => {
    vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
      const page = new URL(url, 'http://x').searchParams.get('page');
      // Managed rows are not drawn, which keeps this render small.
      return json({ data: Array.from({ length: 100 }, (_, i) => rule({ id: `r-${page}-${i}`, managedByMonitorId: 'm' })) });
    });
    render(<LegacyRulesTable />);
    expect(await screen.findByTestId('legacy-rules-truncated')).toBeTruthy();
    expect(screen.queryByText(/No standalone alert rules/)).toBeNull();
  });
});

// What the two lists of alert rules on /alerts/monitors ask for and do. Written on the lists before they used the shared one.
import '@/lib/i18n';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';
import BuiltInAlertRules from './BuiltInAlertRules';
import LegacyRulesTable from './LegacyRulesTable';
import { hashForView, viewFromHash } from './monitorFilterQuery';
import { alertsPerson, convertButton, ruleRow, ruleSwitch } from './ruleListTestKit';

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const rule = (over: Record<string, unknown> = {}) => ({
  id: 'r-1', name: 'Patch job failures', severity: 'high', orgId: 'org-1', partnerId: null, isActive: true, managedByMonitorId: null,
  convertedToMonitorId: null, templateName: 'Patching', targetType: 'org', ...over,
});
const requests = () => request.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}`);

beforeEach(() => {
  window.location.hash = '';
  request.mockReset();
  vi.mocked(showToast).mockReset();
  vi.mocked(navigateTo).mockReset();
  useAuthStore.setState(alertsPerson());
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Contoso' }] } as never);
});
afterEach(() => {
  useAuthStore.setState({ user: null } as never);
  window.location.hash = '';
});

describe('Built-in alerts: requests and actions', () => {
  it('reads every built-in rule of the organization', async () => {
    request.mockResolvedValue(json({ data: [rule({ systemManaged: true })] }));
    render(<BuiltInAlertRules orgId="org-1" />);
    await ruleRow('Patch job failures');
    expect(requests()).toEqual(['GET /alerts/rules?limit=100&systemManaged=true&orgId=org-1']);
  });

  it('shows name, organization and whether it is on', async () => {
    request.mockResolvedValue(json({ data: [rule({ systemManaged: true })] }));
    render(<BuiltInAlertRules />);
    const row = await ruleRow('Patch job failures');
    expect(within(row).getAllByRole('cell').map((cell) => cell.textContent).slice(0, 2)).toEqual(['Patch job failures', 'Contoso']);
    expect(ruleSwitch(row)).toBeChecked();
  });

  it('the switch turns the rule off in place, and says so', async () => {
    request.mockResolvedValueOnce(json({ data: [rule({ systemManaged: true })] })).mockResolvedValueOnce(json({ isActive: false }));
    render(<BuiltInAlertRules />);
    fireEvent.click(ruleSwitch(await ruleRow('Patch job failures'))!);
    await waitFor(async () => expect(ruleSwitch(await ruleRow('Patch job failures'))).not.toBeChecked());
    expect(request).toHaveBeenLastCalledWith('/alerts/rules/r-1/active', { method: 'PATCH', body: '{"isActive":false}' });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Patch job failures switched off' }));
    expect(requests()).toHaveLength(2);
  });
});

describe('Legacy alert rules: requests and actions', () => {
  it('reads the rules that need conversion', async () => {
    request.mockResolvedValue(json({ data: [rule()] }));
    render(<LegacyRulesTable />);
    const row = await ruleRow('Patch job failures');
    expect(requests()).toEqual(['GET /alerts/rules?limit=100&needsConversion=true&page=1']);
    expect(within(row).getAllByRole('cell').map((cell) => cell.textContent).slice(0, 4)).toEqual(['Patch job failures', 'Patching', 'Organization', 'Contoso']);
  });

  it('Convert asks nothing, makes the monitor and opens it', async () => {
    const onConverted = vi.fn();
    request.mockResolvedValueOnce(json({ data: [rule()] })).mockResolvedValueOnce(json({ data: { monitorId: 'm-9' } }, 201));
    render(<LegacyRulesTable onConverted={onConverted} />);
    fireEvent.click(convertButton(await ruleRow('Patch job failures'))!);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/alerts/monitors/m-9'));
    expect(requests()[1]).toBe('POST /monitor-definitions/convert-from-rule/r-1');
    expect(onConverted).toHaveBeenCalledTimes(1);
  });

  it('a rule that was converted says so and is not converted again', async () => {
    request.mockResolvedValue(json({ data: [rule({ convertedToMonitorId: 'm-1' })] }));
    render(<LegacyRulesTable />);
    const row = await ruleRow('Patch job failures');
    expect(within(row).getByText('Converted')).toBeInTheDocument();
    expect(convertButton(row)).toBeNull();
  });

  it('a refused conversion is said beside the rule', async () => {
    request.mockResolvedValueOnce(json({ data: [rule()] })).mockResolvedValueOnce(json({ error: 'RULE_NOT_CONVERTIBLE' }, 409));
    render(<LegacyRulesTable />);
    const row = await ruleRow('Patch job failures');
    fireEvent.click(convertButton(row)!);
    expect(await within(row).findByText('This rule\'s conditions cannot be expressed as a single monitor.')).toBeInTheDocument();
  });
});

describe('the addresses that lead to these lists', () => {
  it('/alerts/monitors#needs-conversion (an alert of a legacy rule) names the view that holds them', () => {
    expect(viewFromHash('#needs-conversion')).toBe('needs-conversion');
    // The keys of a list behind it do not change the view, and another view keeps them.
    expect(viewFromHash('#needs-conversion&legacy.q=cpu')).toBe('needs-conversion');
    expect(hashForView('#builtin.q=patch', 'needs-conversion')).toBe('#needs-conversion&builtin.q=patch');
  });
});

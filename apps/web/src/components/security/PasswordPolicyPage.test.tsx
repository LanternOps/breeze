import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListSecurityStatusProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The Password policy page on the shared device list (#13868, W6b item 3).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import PasswordPolicyPage from './PasswordPolicyPage';
import { securityStatusFixture } from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'password-policy-list';
const ORG_A = 'org-a';
const SUMMARY = {
  total: 8, compliant: 5, nonCompliant: 3, compliancePercent: 63,
  commonFailures: [{ rule: 'Minimum length', count: 3 }],
};

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { passwordPolicyCompliant: true, localAccounts: 4, adminAccounts: 1 }),
  device(2, {
    passwordPolicyCompliant: false,
    localAccounts: 7,
    adminAccounts: 3,
    passwordPolicyChecks: [
      { rule: 'Minimum length', key: 'minLength', pass: false, current: '6', required: '12' },
      { rule: 'Complexity', key: 'complexity', pass: true },
    ],
  }),
];

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    if (url.startsWith('/security/password-policy')) return json({ data: [], summary: SUMMARY });
    return json({ data: [] });
  });
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/security/password-policy');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('PasswordPolicyPage on the shared device list', () => {
  it('reads the securityStatus projection, one row per device', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    expect(server.queries[0]).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
  });

  it('draws the compliance and account columns, each sorting on the server', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    const t = await table();
    expect(within(t).getByTestId(`password-compliant-${uuid(1)}`)).toHaveTextContent('Compliant');
    expect(within(t).getByTestId(`password-compliant-${uuid(2)}`)).toHaveTextContent('Non-compliant');
    expect(within(t).getByTestId(`password-local-${uuid(2)}`)).toHaveTextContent('7');
    expect(within(t).getByTestId(`password-admin-${uuid(2)}`)).toHaveTextContent('3');

    for (const [name, key] of [
      ['Status', 'securityStatus.passwordPolicyCompliant'],
      ['Local Accts', 'securityStatus.localAccounts'],
      ['Admin Accts', 'securityStatus.adminAccounts'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  it.each([
    ['Compliant', { field: 'securityStatus.passwordPolicyCompliant', operator: 'equals', value: true }],
    ['Non-compliant', { field: 'securityStatus.passwordPolicyCompliant', operator: 'equals', value: false }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  it('keeps the summary tiles and common failures from the password policy endpoint', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await waitFor(() => expect(screen.getByTestId('password-stat-total')).toHaveTextContent('8'));
    expect(screen.getByTestId('password-stat-compliant')).toHaveTextContent('5');
    expect(screen.getByTestId('password-stat-noncompliant')).toHaveTextContent('3');
    expect(screen.getByTestId('password-stat-compliance')).toHaveTextContent('63%');
    expect(screen.getByTestId('password-common-failures')).toHaveTextContent('Minimum length');
    expect(server.calls.filter((c) => c.url.startsWith('/security/password-policy')).map((c) => c.url))
      .toEqual(['/security/password-policy?limit=1']);
  });

  it('Details shows each check of the device', async () => {
    serve();
    render(<PasswordPolicyPage />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(2)}`)[0]!);
    const drawer = await screen.findByTestId('password-policy-details');
    expect(within(drawer).getByText('host-2')).toBeInTheDocument();
    expect(within(drawer).getAllByTestId(/^password-check-/).map((r) => r.textContent)).toEqual([
      'Minimum lengthFail612',
      'ComplexityPass--',
    ]);
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<PasswordPolicyPage />);
    expect(await screen.findByTestId('security-password-policy-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('password-stat-total')).toBeNull();
  });
});

import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth,
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import AdminAuditPage from './AdminAuditPage';
import AntivirusPage from './AntivirusPage';
import EncryptionPage from './EncryptionPage';
import FirewallPage from './FirewallPage';
import OtherEdrDetectionList from './OtherEdrDetectionList';
import PasswordPolicyPage from './PasswordPolicyPage';
import RuleSetEditor from './detectionRules/RuleSetEditor';
import { countsAnswer, COUNTS_URL } from './securityTestFixtures';
import { describeFailedReads } from './readStatesSuite';
import { answer, deferred, FAULTS, reads, refuse, serve, settle, type Handler } from './readStatesTestKit';

const signIn = (...permissions: Array<{ resource: string; action: string }>) => useAuthStore.setState({
  user: { id: 'u1', email: 'u@example.test', name: 'U', permissions },
} as never);

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  signIn({ resource: '*', action: '*' });
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [{ id: 'o', name: 'Org' }] } as never);
});

const AUDIT = '/security/admin-audit';
const account = (username: string, passwordAgeDays: number) =>
  ({ username, isBuiltIn: false, enabled: true, lastLogin: '2026-06-01T00:00:00Z', passwordAgeDays, issues: [] });
const audit = (name: string, over: object = {}): Handler => () => answer({
  data: [{ deviceId: name, deviceName: name, os: 'windows', adminAccounts: [account('root', 0), account('ops', 12)], totalAdmins: 2, hasIssues: false, issueTypes: [] }],
  summary: { totalDevices: 7, devicesWithIssues: 1, totalAdmins: 9, defaultAccounts: 1, weakPasswords: 1, staleAccounts: 1, notReported: 1 },
  pagination: { page: 1, limit: 50, total: 80, totalPages: 2 },
  ...over,
});
const noDevices = audit('x', { data: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 0 } });

const DETECTIONS = '/edr/detections';
const edrStatus = { providers: [], coverage: { partial: false, notes: [] } } as never;
const detections = () => answer({
  data: [{ id: 'x', provider: 'p', providerLabel: 'P', threatName: 'Trojan', severity: 'high', status: 'open', detectedAt: '2026-06-01T00:00:00Z', breezeDeviceId: null, deviceName: 'PC', promotedIncidentId: null }],
  pagination: { total: 1, limit: 25, offset: 0 },
  coverage: { partial: false, notes: [] },
});

describeFailedReads(fetchWithAuth, [
  { name: 'Admin audit', el: () => <AdminAuditPage />, url: AUDIT, id: 'security-admin-audit', full: audit('WS-1'), shown: 'WS-1', empty: /No devices found/, readsAgain: 2 },
]);

describe('Admin audit', () => {
  it('shows no totals while they are not known', async () => {
    serve(fetchWithAuth, { [AUDIT]: FAULTS[0]![1] });
    render(<AdminAuditPage />);
    await screen.findByTestId('security-admin-audit-error');
    expect(screen.getAllByText('—')).toHaveLength(7);
  });

  it('leaves out a password age that nothing measured, and shows one that was', async () => {
    serve(fetchWithAuth, { [AUDIT]: audit('WS-1') });
    render(<AdminAuditPage />);
    fireEvent.click(await screen.findByTestId('admin-audit-admins-WS-1'));
    expect(await screen.findByText('12d')).toBeInTheDocument();
    expect(screen.queryByText('0d')).toBeNull();
    expect(screen.getByText('root').closest('tr')).toHaveTextContent('Not reported');
  });

  it('keeps the rows, busy, until the next page answers, and drops them when it fails', async () => {
    const next = deferred<Response>();
    serve(fetchWithAuth, { [`${AUDIT}?page=2`]: () => next.promise, [AUDIT]: audit('WS-1') });
    const { container } = render(<AdminAuditPage />);
    await screen.findByText('WS-1');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await settle();
    expect(screen.getByText('WS-1')).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    next.resolve(answer({}, 500));
    expect(await screen.findByTestId('security-admin-audit-error')).toBeInTheDocument();
    expect(screen.queryByText('WS-1')).toBeNull();
  });

  it('tells no devices and nothing that matches apart', async () => {
    serve(fetchWithAuth, { [AUDIT]: noDevices });
    render(<AdminAuditPage />);
    expect(await screen.findByTestId('security-admin-audit-none')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Issue filter'), { target: { value: 'weak_password' } });
    fireEvent.click(await screen.findByTestId('security-admin-audit-no-match-clear-filters'));
    expect(await screen.findByTestId('security-admin-audit-none')).toBeInTheDocument();
    expect(screen.getByLabelText('Issue filter')).toHaveValue('');
  });
});

describe('Other EDR detections', () => {
  it.each(FAULTS)('shows the failure in place of the list after %s, with no count, and Retry', async (_n, fault) => {
    const routes: Record<string, Handler> = { [DETECTIONS]: fault };
    serve(fetchWithAuth, routes);
    render(<OtherEdrDetectionList status={edrStatus} />);
    const retry = await screen.findByTestId('other-edr-error-retry');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(/of 0/)).toBeNull();
    const before = reads(fetchWithAuth, DETECTIONS);
    routes[DETECTIONS] = detections;
    fireEvent.click(retry);
    expect(await screen.findByTestId('other-edr-row-x')).toHaveTextContent('Trojan');
    expect(reads(fetchWithAuth, DETECTIONS)).toBe(before + 1);
  });
});

const LIST = '/devices/query';
const noRows = () => answer({ data: [], pagination: { page: 1, pageSize: 50, total: 0 }, appliedSort: null, evaluatedAt: '2026-06-01T00:00:00Z' });
const bodyOf = (init?: RequestInit) => String(init?.body ?? '');
/** Answers the counts requests whose body passes `failing` with `fault`. */
const countsExcept = (failing: (body: string) => boolean, fault: Handler, counts: Record<string, number>): Handler => (url, init) =>
  (failing(bodyOf(init)) ? fault(url, init) : countsAnswer(counts)(url, JSON.parse(bodyOf(init)))!);
const countsReads = (part: (body: string) => boolean) =>
  fetchWithAuth.mock.calls.filter(([url, init]) => url === COUNTS_URL && part(bodyOf(init))).length;
const isProviders = (body: string) => body.includes('"securityStatus.provider"');
const isTiles = (body: string) => !isProviders(body);
const COUNTS = { total: 12, protected: 6, unprotected: 2, unknown: 1, notReported: 3, enabled: 5, disabled: 4, compliant: 5, nonCompliant: 4, 'provider:sophos': 2 };

const PAGES: Array<[string, ReactElement, string, string, string]> = [
  ['Antivirus', <AntivirusPage key="a" />, 'antivirus-summary-error', 'antivirus-stat-total', 'antivirus-list'],
  ['Encryption', <EncryptionPage key="e" />, 'encryption-summary-error', 'encryption-state-total', 'encryption-list'],
  ['Firewall', <FirewallPage key="f" />, 'firewall-summary-error', 'firewall-stat-total', 'firewall-list'],
  ['Password policy', <PasswordPolicyPage key="p" />, 'password-summary-error', 'password-stat-total', 'password-policy-list'],
];

describe.each(PAGES)('%s: the tiles and the list', (_name, el, error, total, list) => {
  it.each(FAULTS)('says over the tiles that they failed with %s, and Retry reads the tiles alone', async (_n, fault) => {
    const routes: Record<string, Handler> = { [COUNTS_URL]: countsExcept(isTiles, fault, COUNTS), [LIST]: noRows };
    serve(fetchWithAuth, routes);
    render(el);
    const retry = await screen.findByTestId(`${error}-retry`);
    expect(screen.getByTestId(total)).toHaveTextContent('—');
    await settle();
    const tilesBefore = countsReads(isTiles);
    const providersBefore = countsReads(isProviders);
    const listBefore = fetchWithAuth.mock.calls.filter(([url]) => url === LIST).length;
    routes[COUNTS_URL] = countsExcept(() => false, fault, COUNTS);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId(error)).toBeNull());
    expect(screen.getByTestId(total)).not.toHaveTextContent('—');
    expect(countsReads(isTiles)).toBeGreaterThan(tilesBefore);
    expect(countsReads(isProviders)).toBe(providersBefore);
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === LIST)).toHaveLength(listBefore);
  });

  it('offers to add the first device when there is none, to someone who may', async () => {
    serve(fetchWithAuth, { [COUNTS_URL]: countsExcept(() => false, refuse, COUNTS), [LIST]: noRows });
    const first = render(el);
    expect(await screen.findByTestId(`${list}-add-device`)).toHaveAttribute('href', '/devices#add-device');
    first.unmount();
    signIn({ resource: 'devices', action: 'read' });
    render(el);
    expect(await screen.findByTestId(`${list}-none`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${list}-add-device`)).toBeNull();
  });
});

describe('Antivirus: the providers', () => {
  it.each(FAULTS)('says that the distribution failed with %s, and Retry reads it alone', async (_n, fault) => {
    const routes: Record<string, Handler> = { [COUNTS_URL]: countsExcept(isProviders, fault, COUNTS), [LIST]: noRows };
    serve(fetchWithAuth, routes);
    render(<AntivirusPage />);
    const retry = await screen.findByTestId('antivirus-providers-error-retry');
    expect(screen.queryByTestId('antivirus-summary-error')).toBeNull();
    const tilesBefore = countsReads(isTiles);
    routes[COUNTS_URL] = countsExcept(() => false, fault, COUNTS);
    fireEvent.click(retry);
    expect(await screen.findByTestId('antivirus-provider-breakdown')).toBeInTheDocument();
    expect(screen.queryByTestId('antivirus-providers-error')).toBeNull();
    expect(countsReads(isTiles)).toBe(tilesBefore);
  });

  it('says that access is missing when the tiles are refused', async () => {
    serve(fetchWithAuth, { [COUNTS_URL]: refuse, [LIST]: noRows });
    render(<AntivirusPage />);
    expect(await screen.findByTestId('security-antivirus-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });
});

describe('Password policy: the common failures', () => {
  const FAILURES = '/security/password-policy';
  const pageRoutes = (failures: Handler): Record<string, Handler> =>
    ({ [FAILURES]: failures, [COUNTS_URL]: countsExcept(() => false, refuse, COUNTS), [LIST]: noRows });

  it.each(FAULTS)('says that they failed with %s, and Retry reads them alone', async (_n, fault) => {
    const routes = pageRoutes(fault);
    serve(fetchWithAuth, routes);
    render(<PasswordPolicyPage />);
    const retry = await screen.findByTestId('password-common-failures-error-retry');
    await settle();
    const tilesBefore = countsReads(isTiles);
    const before = reads(fetchWithAuth, FAILURES);
    routes[FAILURES] = () => answer({ summary: { commonFailures: [{ rule: 'Minimum length', count: 3 }] } });
    fireEvent.click(retry);
    expect(await screen.findByText('Minimum length')).toBeInTheDocument();
    expect(screen.queryByTestId('password-common-failures-error')).toBeNull();
    expect(reads(fetchWithAuth, FAILURES)).toBe(before + 1);
    expect(countsReads(isTiles)).toBe(tilesBefore);
  });

  it('says that access is missing, without a Retry', async () => {
    serve(fetchWithAuth, pageRoutes(refuse));
    render(<PasswordPolicyPage />);
    expect(await screen.findByTestId('password-common-failures-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });
});

describe('A detection rule set that is not there', () => {
  const noop = () => {};
  const editor = () => render(<RuleSetEditor setId="gone" tab="rules" onTabChange={noop} onImported={() => {}} onChanged={noop} onDeleted={noop} />);

  it('says so, with the way back and no Retry', async () => {
    serve(fetchWithAuth, { '/': () => answer({ error: 'Not found' }, 404) });
    editor();
    expect(await screen.findByTestId('rule-set-not-found-home')).toHaveAttribute('href', '/security/detection-rules');
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('still offers Retry after a 500', async () => {
    serve(fetchWithAuth, { '/': FAULTS[0]![1] });
    editor();
    expect(await screen.findByTestId('rule-set-editor-retry')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-set-not-found')).toBeNull();
  });
});

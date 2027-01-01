import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
import PasswordPolicyPage from './PasswordPolicyPage';
import RuleSetEditor from './detectionRules/RuleSetEditor';
import { countsAnswer, COUNTS_URL } from './securityTestFixtures';
import ThreatsPage from './threats/ThreatsPage';
import { exampleAnswer, exampleRow } from './threats/threatsTestKit';
import { answer, deferred, FAULTS, follow, reads, refuse, serve, settle, type Handler } from './readStatesTestKit';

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

const FINDINGS = '/security/findings';

describe('Threats', () => {
  it.each(FAULTS)('shows the failure in place of the list after %s, with no number, and Retry', async (_n, fault) => {
    const routes: Record<string, Handler> = { [FINDINGS]: fault };
    serve(fetchWithAuth, routes);
    render(<ThreatsPage />);
    const retry = await screen.findByTestId('findings-state-retry');
    expect(screen.queryByRole('table')).toBeNull();
    // Neither a total nor the numbers of the quick filters.
    expect(screen.getByTestId('threats-page').textContent).not.toMatch(/\d/);
    const before = reads(fetchWithAuth, FINDINGS);
    routes[FINDINGS] = () => answer(exampleAnswer([exampleRow('huntress')]));
    fireEvent.click(retry);
    expect((await screen.findAllByText('Persistent foothold')).length).toBeGreaterThan(0);
    expect(reads(fetchWithAuth, FINDINGS)).toBe(before + 1);
  });

  it('the rows of another filter do not stay under a failure, nor the failure under the next filter', async () => {
    const slow = deferred<Response>();
    const routes: Record<string, Handler> = { [FINDINGS]: () => answer(exampleAnswer([exampleRow('huntress')])) };
    serve(fetchWithAuth, routes);
    render(<ThreatsPage />);
    await screen.findAllByText('Persistent foothold');
    routes[FINDINGS] = FAULTS[0]![1];
    follow('#findings.q=one');
    await screen.findByTestId('findings-state-error');
    expect(screen.queryByText('Persistent foothold')).toBeNull();
    routes[FINDINGS] = () => slow.promise;
    follow('#findings.q=two');
    await waitFor(() => expect(screen.queryByTestId('findings-state-error')).toBeNull());
    slow.resolve(answer(exampleAnswer([exampleRow('breeze')])));
    expect((await screen.findAllByText('Eicar-Test-File')).length).toBeGreaterThan(0);
  });

  it('an older answer never replaces a newer one, and a switch of the organization leaves no row of it', async () => {
    const [first, second] = [deferred<Response>(), deferred<Response>()];
    serve(fetchWithAuth, { [FINDINGS]: (url) => {
      const asked = new URL(url, 'http://x').searchParams;
      if (asked.get('orgId') === 'o2') return answer(exampleAnswer([exampleRow('edr', { title: 'Of the second' })]));
      return asked.get('search') === 'new' ? second.promise : first.promise;
    } });
    render(<ThreatsPage />);
    await settle();
    follow('#findings.q=new');
    await settle();
    second.resolve(answer(exampleAnswer([exampleRow('huntress', { title: 'Newer' })])));
    expect((await screen.findAllByText('Newer')).length).toBeGreaterThan(0);
    first.resolve(answer(exampleAnswer([exampleRow('breeze', { title: 'Older' })])));
    await settle();
    expect(screen.queryByText('Older')).toBeNull();
    expect(screen.getAllByText('Newer').length).toBeGreaterThan(0);

    act(() => useOrgStore.setState({ currentOrgId: 'o2', allOrgs: false } as never));
    expect((await screen.findAllByText('Of the second')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Newer')).toBeNull();
  });

  it('an answer for the organization before, which comes after the switch, is dropped', async () => {
    const late = deferred<Response>();
    serve(fetchWithAuth, { [FINDINGS]: (url) => (new URL(url, 'http://x').searchParams.get('orgId') === 'o2'
      ? answer(exampleAnswer([exampleRow('edr', { title: 'Of the second' })]))
      : late.promise) });
    render(<ThreatsPage />);
    await settle();
    act(() => useOrgStore.setState({ currentOrgId: 'o2', allOrgs: false } as never));
    await screen.findAllByText('Of the second');
    late.resolve(answer(exampleAnswer([exampleRow('breeze', { title: 'Of the first' })])));
    await settle();
    expect(screen.queryByText('Of the first')).toBeNull();
    expect(screen.getAllByText('Of the second').length).toBeGreaterThan(0);
  });
});

const LIST = '/devices/query';
/** The accounts that the Admin audit page counts apart from its devices. */
const AUDIT: Record<string, Handler> = { '/security/admin-audit': () => answer({ data: [], summary: { devicesWithIssues: 1, totalAdmins: 9, defaultAccounts: 1, weakPasswords: 1, staleAccounts: 1 } }) };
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
  ['Admin audit', <AdminAuditPage key="d" />, 'admin-audit-counts-error', 'admin-audit-stat-total', 'admin-audit-list'],
  ['Antivirus', <AntivirusPage key="a" />, 'antivirus-summary-error', 'antivirus-stat-total', 'antivirus-list'],
  ['Encryption', <EncryptionPage key="e" />, 'encryption-summary-error', 'encryption-state-total', 'encryption-list'],
  ['Firewall', <FirewallPage key="f" />, 'firewall-summary-error', 'firewall-stat-total', 'firewall-list'],
  ['Password policy', <PasswordPolicyPage key="p" />, 'password-summary-error', 'password-stat-total', 'password-policy-list'],
];

describe.each(PAGES)('%s: the tiles and the list', (_name, el, error, total, list) => {
  it.each(FAULTS)('says over the tiles that they failed with %s, and Retry reads the tiles alone', async (_n, fault) => {
    const routes: Record<string, Handler> = { ...AUDIT, [COUNTS_URL]: countsExcept(isTiles, fault, COUNTS), [LIST]: noRows };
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

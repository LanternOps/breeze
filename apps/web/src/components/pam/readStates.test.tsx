import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import PamAuditTab from './PamAuditTab';
import PamRequestsTab from './PamRequestsTab';
import PamRuleModal from './PamRuleModal';
import { useOrgStore } from '../../stores/orgStore';
import PamRulesTab from './PamRulesTab';
import PamSignerGroupsTab from './PamSignerGroupsTab';
import type { PamRule, PamRuleDraft } from './types';
import { describeFailedReads } from '../security/readStatesSuite';
import { answer, deferred, FAULTS, reads, refuse, serve, settle, type Handler } from '../security/readStatesTestKit';
import { onDesktop } from './desktopTestKit';

onDesktop();

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // The Requests tab keeps its filters in the address.
  window.location.hash = '';
});

const REQUESTS = '/pam/elevation-requests';
const ORGS = '/orgs/organizations';
const SITES = '/orgs/sites';
const GROUPS = '/pam/signer-groups';
const requests = (names: string[], total = names.length): Handler => () => answer({
  requests: names.map((name) => ({
    id: name, orgId: 'o', deviceId: 'd', deviceHostname: 'PC', flowType: 'uac_intercept', subjectUsername: name,
    targetExecutablePath: 'a.exe', status: 'pending', requestedAt: '2026-06-10T12:00:00Z',
  })),
  pagination: { page: 1, limit: 50, total },
});
const savedRule = { id: 'r', orgId: 'o', siteId: 'site-1', name: 'Allow installers', enabled: true, priority: 10, matchSigner: 'Acme', verdict: 'auto_approve', createdAt: '', updatedAt: '' } as PamRule;
const rules = () => answer({ rules: [savedRule] });
const groups = () => answer({ signerGroups: [{ id: 'g', name: 'Trusted vendors', signers: ['Acme'] }] });
const named = (...ids: string[]): Handler => () => answer({ data: ids.map((id) => ({ id, name: `Name ${id}` })) });

describeFailedReads(fetchWithAuth, [
  { name: 'Requests', el: () => <PamRequestsTab liveTick={0} />, url: REQUESTS, id: 'pam-requests', full: requests(['jdoe']), shown: 'jdoe', empty: /No elevation requests|0 requests/ },
  { name: 'Audit', el: () => <PamAuditTab liveTick={0} />, url: REQUESTS, id: 'pam-audit', full: requests(['jdoe']), shown: 'jdoe', empty: /No matching history|No elevation requests/ },
  { name: 'Rules', el: () => <PamRulesTab />, url: '/pam/rules', id: 'pam-rules', full: rules, shown: 'Allow installers', empty: /No PAM rules yet/ },
  { name: 'Signer groups', el: () => <PamSignerGroupsTab />, url: GROUPS, id: 'pam-signer-groups', full: groups, shown: 'Trusted vendors', empty: /No signer groups yet/ },
]);

describe.each<[string, string, (tick: number) => ReactElement, string, Handler, string]>([
  ['Requests', 'pam-requests', (n) => <PamRequestsTab liveTick={n} />, REQUESTS, requests(['jdoe']), 'jdoe'],
  ['Audit', 'pam-audit', (n) => <PamAuditTab liveTick={n} />, REQUESTS, requests(['jdoe']), 'jdoe'],
  ['Rules', 'pam-rules', (n) => <PamRulesTab liveTick={n} />, '/pam/rules', rules, 'Allow installers'],
  ['Signer groups', 'pam-signer-groups', (n) => <PamSignerGroupsTab liveTick={n} />, GROUPS, groups, 'Trusted vendors'],
])('%s: a live refresh', (_name, id, el, url, full, shown) => {
  it.each(FAULTS)('keeps the rows under a notice after %s, until Retry reads them again', async (_fault, fault) => {
    const routes: Record<string, Handler> = { [url]: full };
    serve(fetchWithAuth, routes);
    const { rerender } = render(el(0));
    await screen.findByText(shown);
    routes[url] = fault;
    rerender(el(1));
    const retry = await screen.findByTestId(`${id}-stale-retry`);
    expect(screen.getByText(shown)).toBeInTheDocument();
    routes[url] = full;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId(`${id}-stale`)).toBeNull());
    expect(screen.getByText(shown)).toBeInTheDocument();
  });

  it('drops the rows after a refusal', async () => {
    const routes: Record<string, Handler> = { [url]: full };
    serve(fetchWithAuth, routes);
    const { rerender } = render(el(0));
    await screen.findByText(shown);
    routes[url] = refuse;
    rerender(el(1));
    expect(await screen.findByTestId(`${id}-denied`)).toBeInTheDocument();
    expect(screen.queryByText(shown)).toBeNull();
  });

  it('leaves a failure on screen while a tick reads again, and shows what it brings', async () => {
    const routes: Record<string, Handler> = { [url]: FAULTS[0]![1] };
    serve(fetchWithAuth, routes);
    const { rerender } = render(el(0));
    const retry = await screen.findByTestId(`${id}-error-retry`);
    const next = deferred<Response>();
    routes[url] = () => next.promise;
    rerender(el(1));
    await settle();
    expect(screen.getByTestId(`${id}-error-retry`)).toBe(retry);
    next.resolve(await full(url));
    expect(await screen.findByText(shown)).toBeInTheDocument();
  });
});

describe('Requests and Audit: filters and pages', () => {
  it('never leaves the rows of one filter under the failure of another', async () => {
    serve(fetchWithAuth, { [`${REQUESTS}?status=pending`]: requests(['jdoe']), [REQUESTS]: FAULTS[0]![1] });
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByText('jdoe');
    fireEvent.change(screen.getByTestId('pam-filter-status'), { target: { value: 'denied' } });
    expect(await screen.findByTestId('pam-requests-error')).toBeInTheDocument();
    expect(screen.queryByText('jdoe')).toBeNull();
    expect(screen.queryByText(/\d+ requests?/)).toBeNull();
  });

  it.each([
    ['pam-requests', <PamRequestsTab key="r" liveTick={0} />, 'pam-filter-status'],
    ['pam-audit', <PamAuditTab key="a" liveTick={0} />, 'pam-audit-filter-status'],
  ])('%s: a page that fails has a way back to the page before', async (id, el) => {
    serve(fetchWithAuth, {
      [REQUESTS]: (url) => (url.includes('page=2') ? answer({}, 500) : requests(['jdoe'], 80)(url)),
    });
    render(el);
    await screen.findByText('jdoe');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByTestId(`${id}-error`);
    expect(screen.queryByText('jdoe')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(await screen.findByText('jdoe')).toBeInTheDocument();
  });

  it.each([
    ['pam-requests', <PamRequestsTab key="r" liveTick={0} />, 'pam-filter-status'],
    ['pam-audit', <PamAuditTab key="a" liveTick={0} />, 'pam-audit-filter-status'],
  ])('%s: says that nothing matches, and clears the filters', async (id, el, filter) => {
    serve(fetchWithAuth, { [REQUESTS]: requests([]) });
    render(el);
    expect(await screen.findByText('No elevation requests')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId(filter), { target: { value: 'denied' } });
    fireEvent.click(await screen.findByTestId(`${id}-no-match-clear-filters`));
    expect(await screen.findByText('No elevation requests')).toBeInTheDocument();
    expect(screen.getByTestId(filter)).toHaveValue('');
  });
});

describe('Filters of requests', () => {
  it('the audit survives a date that no calendar has', async () => {
    serve(fetchWithAuth, { [REQUESTS]: requests(['jdoe']) });
    render(<PamAuditTab liveTick={0} />);
    await screen.findByText('jdoe');
    // Not through the field: jsdom refuses what a browser lets one type.
    const from = screen.getByTestId('pam-audit-filter-from');
    from.setAttribute('type', 'text');
    fireEvent.change(from, { target: { value: '275761-01-01' } });
    await settle();
    expect(await screen.findByText('jdoe')).toBeInTheDocument();
  });

  it('an old failure is not said again when its filter comes back', async () => {
    const again = deferred<Response>();
    let failing = false;
    const routes: Record<string, Handler> = {
      [REQUESTS]: (url) => {
        if (url.includes('status=denied')) return answer({}, 500);
        return failing ? again.promise : requests(['jdoe'])(url);
      },
    };
    serve(fetchWithAuth, routes);
    render(<PamRequestsTab liveTick={0} />);
    await screen.findByText('jdoe');
    fireEvent.change(screen.getByTestId('pam-filter-status'), { target: { value: 'denied' } });
    await screen.findByTestId('pam-requests-error');
    failing = true;
    fireEvent.change(screen.getByTestId('pam-filter-status'), { target: { value: 'pending' } });
    await settle();
    expect(screen.queryByTestId('pam-requests-stale')).toBeNull();
    expect(screen.queryByTestId('pam-requests-error')).toBeNull();
    again.resolve(await requests(['jdoe'])(''));
    expect(await screen.findByText('jdoe')).toBeInTheDocument();
  });
});

describe('The rule form', () => {
  // A new rule starts with the organization that the header names.
  beforeEach(() => useOrgStore.setState({ currentOrgId: 'o' }));
  afterEach(() => useOrgStore.setState({ currentOrgId: null }));

  const options = (over: Record<string, Handler> = {}): Record<string, Handler> =>
    ({ [ORGS]: named('o'), [SITES]: named('site-1'), [GROUPS]: groups, ...over });
  const create = () => {
    const el = render(<PamRuleModal rule={null} onClose={() => {}} onSaved={() => {}} />);
    fireEvent.change(screen.getByTestId('pam-rule-name'), { target: { value: 'New' } });
    fireEvent.change(screen.getByTestId('pam-rule-path'), { target: { value: 'C:\\a.exe' } });
    return el;
  };
  const submit = () => screen.getByTestId('pam-rule-submit');
  const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PATCH');

  it.each(FAULTS)('does not make a rule for the whole organization because the sites failed with %s', async (_n, fault) => {
    const routes = options({ [SITES]: fault });
    serve(fetchWithAuth, routes);
    create();
    const retry = await screen.findByTestId('pam-rule-sites-retry');
    expect(screen.getByTestId('pam-rule-site')).not.toHaveTextContent('Org-wide');
    expect(submit()).toBeDisabled();
    fireEvent.submit(submit().closest('form')!);
    await settle();
    expect(writes()).toHaveLength(0);
    routes[SITES] = named('site-1');
    const orgsBefore = reads(fetchWithAuth, ORGS);
    fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: 'Name site-1' })).toBeInTheDocument();
    expect(reads(fetchWithAuth, ORGS)).toBe(orgsBefore);
    expect(screen.queryByTestId('pam-rule-sites-failed')).toBeNull();
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  it.each(FAULTS)('waits for the organizations after %s, and reads them again', async (_n, fault) => {
    const routes = options({ [ORGS]: fault });
    serve(fetchWithAuth, routes);
    create();
    const retry = await screen.findByTestId('pam-rule-orgs-retry');
    expect(submit()).toBeDisabled();
    routes[ORGS] = named('o', 'p');
    fireEvent.click(retry);
    expect(await screen.findByTestId('pam-rule-org')).toHaveValue('o');
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  it.each(FAULTS)('says that the signer groups are missing after %s, and still saves', async (_n, fault) => {
    const routes = options({ [GROUPS]: fault });
    serve(fetchWithAuth, routes);
    create();
    const retry = await screen.findByTestId('pam-rule-signer-groups-retry');
    await waitFor(() => expect(submit()).toBeEnabled());
    routes[GROUPS] = groups;
    fireEvent.click(retry);
    expect(await screen.findByRole('option', { name: 'Trusted vendors' })).toBeInTheDocument();
    expect(screen.queryByTestId('pam-rule-signer-groups-failed')).toBeNull();
  });

  it('says for each choice that access is missing, without a Retry', async () => {
    serve(fetchWithAuth, options({ [ORGS]: refuse, [SITES]: refuse, [GROUPS]: refuse }));
    create();
    for (const id of ['orgs', 'sites', 'signer-groups']) expect(await screen.findByTestId(`pam-rule-${id}-denied`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(submit()).toBeDisabled();
  });

  it('saves an edited rule with the site and the signer group it has, when neither list could be read', async () => {
    serve(fetchWithAuth, options({ [SITES]: FAULTS[0]![1], [GROUPS]: FAULTS[0]![1], '/pam/rules/r': () => answer({ success: true }) }));
    const rule = { ...savedRule, matchSigner: null, matchSignerGroupId: 'g' } as PamRule;
    render(<PamRuleModal rule={rule} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByTestId('pam-rule-sites-failed');
    expect(screen.getByTestId('pam-rule-site')).toHaveValue('site-1');
    expect(screen.getByTestId('pam-rule-match-signer-group')).toHaveValue('g');
    fireEvent.click(submit());
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(JSON.parse(writes()[0]![1].body)).toMatchObject({ siteId: 'site-1', matchSignerGroupId: 'g' });
  });

  it('waits for the sites of the organization that was chosen last', async () => {
    const second = deferred<Response>();
    serve(fetchWithAuth, options({
      [ORGS]: named('o', 'p'),
      [SITES]: (url) => (url.includes('organizationId=p') ? second.promise : named('site-1')(url)),
    }));
    create();
    await screen.findByRole('option', { name: 'Name site-1' });
    fireEvent.change(screen.getByTestId('pam-rule-org'), { target: { value: 'p' } });
    await settle();
    expect(screen.queryByRole('option', { name: 'Name site-1' })).toBeNull();
    expect(submit()).toBeDisabled();
    second.resolve(await named('site-2')(''));
    expect(await screen.findByRole('option', { name: 'Name site-2' })).toBeInTheDocument();
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  it('says why a rule cannot be created without access to the sites', async () => {
    serve(fetchWithAuth, options({ [SITES]: refuse }));
    create();
    expect(await screen.findByTestId('pam-rule-sites-denied')).toHaveTextContent(/would cover the whole organization/);
    expect(submit()).toBeDisabled();
  });

  it('made from a request, needs no list of organizations: it keeps the one of the request', async () => {
    serve(fetchWithAuth, options({ [ORGS]: FAULTS[0]![1], '/pam/rules': () => answer({ rule: savedRule }) }));
    render(<PamRuleModal rule={null} initial={{ shape: 'executable', name: 'New', orgId: 'o', siteId: 'site-1', matchPathGlob: 'C:\\\\a.exe' } as PamRuleDraft} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByTestId('pam-rule-orgs-failed');
    expect(await screen.findByRole('option', { name: 'Name site-1' })).toBeInTheDocument();
    expect(screen.getByTestId('pam-rule-orgs-failed')).not.toHaveTextContent(/once they are loaded/);
    fireEvent.click(submit());
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(JSON.parse(writes()[0]![1].body)).toMatchObject({ orgId: 'o', siteId: 'site-1' });
  });

  it('keeps the site of an edited rule when the list does not hold it, and saves with it', async () => {
    serve(fetchWithAuth, options({ [SITES]: named('site-2'), '/pam/rules/r': () => answer({ success: true }) }));
    render(<PamRuleModal rule={savedRule} onClose={() => {}} onSaved={() => {}} />);
    await screen.findByRole('option', { name: 'Name site-2' });
    await settle();
    expect(screen.getByTestId('pam-rule-site')).toHaveValue('site-1');
    fireEvent.click(submit());
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(JSON.parse(writes()[0]![1].body)).toMatchObject({ siteId: 'site-1' });
  });

  it.each([['organizations', ORGS, 'pam-rule-orgs-retry'], ['sites', SITES, 'pam-rule-sites-retry']])('an answer without a list of %s is a failed read: a new rule waits', async (_n, url, retry) => {
    serve(fetchWithAuth, options({ [url]: () => answer({}) }));
    create();
    expect(await screen.findByTestId(retry)).toBeInTheDocument();
    expect(submit()).toBeDisabled();
  });

  it('takes the site away with the organization it belongs to', async () => {
    const second = deferred<Response>();
    serve(fetchWithAuth, options({
      [ORGS]: named('o', 'p'),
      [SITES]: (url) => (url.includes('organizationId=p') ? second.promise : named('site-1')(url)),
    }));
    create();
    await screen.findByRole('option', { name: 'Name site-1' });
    fireEvent.change(screen.getByTestId('pam-rule-site'), { target: { value: 'site-1' } });
    await waitFor(() => expect(submit()).toBeEnabled());
    fireEvent.change(screen.getByTestId('pam-rule-org'), { target: { value: 'p' } });
    expect(screen.getByTestId('pam-rule-site')).toHaveValue('');
    expect(submit()).toBeDisabled();
    second.resolve(await named('site-2')(''));
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  it('says that the site of the request is not in the organization, and asks for the signer groups of that one', async () => {
    serve(fetchWithAuth, options({ [SITES]: named('site-2') }));
    render(<PamRuleModal rule={null} initial={{ shape: 'executable', name: 'New', orgId: 'o', siteId: 'site-1', matchPathGlob: 'C:\\a.exe' } as PamRuleDraft} onClose={() => {}} onSaved={() => {}} />);
    expect(await screen.findByTestId('pam-rule-site-scope-notice')).toBeInTheDocument();
    expect(screen.getByTestId('pam-rule-site')).toHaveValue('');
    expect(reads(fetchWithAuth, `${GROUPS}?orgId=o`)).toBe(1);
  });
});

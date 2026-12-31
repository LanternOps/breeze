import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
}));

import { i18n, loadLocale } from '@/lib/i18n';
import PamRulesTab from './PamRulesTab';
import { answer, deferred, FAULTS, serve, type Handler } from '../security/readStatesTestKit';

const base = { id: 'r1', orgId: 'o', name: 'Rule', enabled: true, priority: 1, verdict: 'auto_approve', matchNegate: null, matchRiskTierStale: false, matchRiskTierValidTiers: null, createdAt: '', updatedAt: '' };
let routes: Record<string, Handler>;
const withRule = (over: Record<string, unknown>) => { routes['/pam/rules'] = () => answer({ rules: [{ ...base, ...over }] }); };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  routes = {
    '/orgs/sites': () => answer({ data: [{ id: 'site-1', name: 'HQ' }] }),
    '/pam/signer-groups': () => answer({ signerGroups: [{ id: 'g1', name: 'Trusted vendors', signers: [] }] }),
  };
  serve(fetchWithAuth, routes);
});
afterEach(() => i18n.changeLanguage('en'));

const criteria = async () => {
  render(<PamRulesTab />);
  await screen.findByTestId('pam-rule-row-r1');
  return screen.getByTestId('pam-rule-criteria-r1');
};
const lines = (el: HTMLElement) => [...el.querySelectorAll('li')].map((li) => li.textContent);
const HASH = 'ab'.repeat(32);

describe('What a rule looks at', () => {
  it.each<[Record<string, unknown>, string]>([
    [{ matchSigner: 'Acme' }, 'Signed by Acme'],
    [{ matchSigner: 'Acme', matchNegate: ['signer'] }, 'Signed, but not by Acme'],
    [{ matchSignerThumbprint: HASH }, `Signing certificate is ${HASH}`],
    [{ matchHash: HASH }, `File hash is ${HASH}`],
    [{ matchPathGlob: 'C:\\Tools\\**', matchNegate: ['pathGlob'] }, 'Path is known and does not match C:\\Tools\\**'],
    [{ matchParentImage: 'explorer.exe' }, 'Started by explorer.exe'],
    [{ matchCommandLine: '/S <x> & {{y}}' }, 'Command line contains /S <x> & {{y}}'],
    [{ matchUser: 'ACME\\jdoe' }, 'User is ACME\\jdoe'],
    [{ matchAdGroup: 'Helpdesk', matchNegate: ['adGroup'] }, 'AD groups of the user are known and do not include Helpdesk'],
    [{ matchToolName: 'run_script' }, 'AI tool is run_script'],
    [{ matchToolName: 'x', matchRiskTier: 0 }, 'Risk tier is 0'],
    [{ matchSignerThumbprint: HASH, matchNegate: ['signerThumbprint'] }, `Signing certificate is known and is not ${HASH}`],
    [{ matchHash: HASH, matchNegate: ['hash'] }, `File hash is known and is not ${HASH}`],
    [{ matchParentImage: 'a.exe', matchNegate: ['parentImage'] }, 'Started by a known program, but not by a.exe'],
    [{ matchCommandLine: '/S', matchNegate: ['commandLine'] }, 'Command line is known and does not contain /S'],
    [{ matchUser: 'x', matchNegate: ['user'] }, 'User is not x'],
    [{ matchToolName: 'x', matchNegate: ['toolName'] }, 'An AI tool, but not x'],
    [{ matchToolName: 'x', matchRiskTier: 2, matchNegate: ['riskTier'] }, 'Risk tier is known and is not 2'],
  ])('%j reads as a sentence', async (over, text) => {
    withRule(over);
    expect(lines(await criteria())).toContain(text);
  });

  it('names a signer group, and the days and time zone of a time window', async () => {
    withRule({ matchSignerGroupId: 'g1', timeWindow: { start: '08:00', end: '18:00', days: [1, 5] } });
    const el = await criteria();
    await waitFor(() => expect(lines(el)).toEqual(['Signed by one of the group Trusted vendors', 'Between 08:00 and 18:00 (UTC), Mon, Fri']));
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['over midnight, with days, as the two parts of each day', { start: '22:00', end: '06:00', days: [1] }, 'Between 00:00 and 06:00, and between 22:00 and 24:00 (UTC), Mon'],
    ['over midnight, every day', { start: '22:00', end: '06:00' }, 'Between 00:00 and 06:00, and between 22:00 and 24:00 (UTC)'],
    ['with hours of one digit, by the time and not by the text', { start: '9:00', end: '10:00', days: [] }, 'Between 9:00 and 10:00 (UTC)'],
    ['that is not a time', { start: '08:00', end: '25:00' }, 'Never: the time window 08:00 – 25:00 (UTC) is not valid'],
    ['in a time zone that does not exist', { start: '08:00', end: '18:00', timezone: 'Mars/Base' }, 'Never: the time window 08:00 – 18:00 (Mars/Base) is not valid'],
  ])('says a time window %s', async (_what, timeWindow, text) => {
    withRule({ matchSigner: 'Acme', timeWindow });
    expect(lines(await criteria())).toEqual(['Signed by Acme', text]);
  });

  it('says that nobody of a signer group may have signed', async () => {
    withRule({ matchSignerGroupId: 'g1', matchNegate: ['signerGroup'] });
    const el = await criteria();
    await waitFor(() => expect(lines(el)).toEqual(['Signed, but not by any of the group Trusted vendors']));
  });

  it('shows a condition it does not know as it is stored', async () => {
    withRule({ matchSigner: 'Acme', matchCountry: 'NL', matchDepth: 0, matchNothing: null, matchNegate: ['signer', 'country'], timeWindow: { start: '08:00', end: '18:00', holidays: true } });
    expect(lines(await criteria())).toEqual([
      'Signed, but not by Acme',
      expect.stringContaining('08:00'),
      'timeWindow.holidays: true',
      'matchCountry: NL',
      'matchDepth: 0',
      'matchNegate: country',
    ]);
  });

  it('is said in the language of the user', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    withRule({ matchSigner: 'Acme', matchNegate: ['signer'] });
    expect(lines(await criteria())).toEqual(['Signiert, aber nicht von Acme']);
  });
});

describe('A site or signer group whose name is not known', () => {
  beforeEach(() => withRule({ siteId: 'site-9', matchSignerGroupId: 'g9' }));

  it.each(FAULTS)('is said to be unread after %s, beside its id, and Retry reads the names', async (_name, fault) => {
    routes['/orgs/sites'] = fault;
    routes['/pam/signer-groups'] = fault;
    const el = await criteria();
    await waitFor(() => expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('Name could not be read'));
    expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('site-9');
    await waitFor(() => expect(el).toHaveTextContent('Name could not be read'));
    expect(el).toHaveTextContent('g9');
    routes['/orgs/sites'] = () => answer({ data: [{ id: 'site-9', name: 'Harbour' }] });
    routes['/pam/signer-groups'] = () => answer({ signerGroups: [{ id: 'g9', name: 'Vendors', signers: [] }] });
    fireEvent.click(screen.getByTestId('pam-rules-names-retry'));
    await waitFor(() => expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('Harbour'));
    await waitFor(() => expect(el).toHaveTextContent('Vendors'));
    expect(screen.queryByTestId('pam-rules-names')).toBeNull();
  });

  it('is said to be unread when the lists do not hold it', async () => {
    await criteria();
    await waitFor(() => expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('Name could not be read'));
    expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('site-9');
  });

  it('is read again when a rule comes that needs a new name', async () => {
    withRule({ siteId: 'site-1', matchSignerGroupId: 'g1' });
    const { rerender } = render(<PamRulesTab liveTick={0} />);
    await waitFor(() => expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('HQ'));
    routes['/orgs/sites'] = () => answer({ data: [{ id: 'site-new', name: 'Harbour' }] });
    withRule({ siteId: 'site-new', matchSignerGroupId: 'g1' });
    rerender(<PamRulesTab liveTick={1} />);
    await waitFor(() => expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('Harbour'));
  });

  it('is not called unread while the names are on their way', async () => {
    const late = deferred<Response>();
    routes['/orgs/sites'] = () => late.promise;
    await criteria();
    expect(screen.getByTestId('pam-rule-scope-r1')).not.toHaveTextContent('could not be read');
    late.resolve(answer({ data: [{ id: 'site-9', name: 'Harbour' }] }));
    await waitFor(() => expect(screen.getByTestId('pam-rule-scope-r1')).toHaveTextContent('Harbour'));
  });
});

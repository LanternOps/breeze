/** The editor opened with the choice of a run dialog (#15671): the real stores, storage and form; only the network is replaced. */
import '@/lib/i18n';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pickedEntity } from '../../configurationPolicies/featureTabs/entityPickerTestUtils';

const net = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', async () => ({ registerOrgIdProvider: vi.fn(), ...(await vi.importActual<object>('../../../stores/auth')), fetchWithAuth: net.fetchWithAuth }));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn().mockResolvedValue('soft') }));
vi.mock('@/lib/navigation', () => nav);
vi.mock('../../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: true, loaded: true }) }));
const may = vi.hoisted(() => ({ write: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (_r: string, a: string) => a !== 'write' || may.write }) }));
const jwt = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => jwt.value, getJwtClaims: () => ({ scope: 'partner', partnerId: 'p1', orgId: null }) }));
vi.mock('./FlowDocumentTab', () => ({
  FlowDocumentTab: ({ text, onChange }: { text: string; onChange: (text: string) => void }) =>
    <textarea data-testid="mock-doc" value={text} onChange={(e) => onChange(e.target.value)} />,
}));
vi.mock('../FlowEnableDialog', () => ({ FlowEnableDialog: () => <div data-testid="mock-enable" /> }));

import FlowEditorPage from './FlowEditorPage';
import { resetFlowLookups } from '../flowLookups';
import { FLOW_PREFILL_STORAGE_PREFIX, putFlowPrefill, readFlowPrefill, type FlowPrefill } from '@/lib/flowPrefill';
import { orgSwitchKeptHash } from '@/lib/orgSwitch';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore, type Organization } from '../../../stores/orgStore';

const ME = 'user-1';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SCRIPT = '33333333-3333-4333-8333-333333333333';
const SITE = '44444444-4444-4444-8444-444444444444';
const GROUP = '55555555-5555-4555-8555-555555555555';
const FLOW = '77777777-7777-4777-8777-777777777777';
const device = (i: number) => `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`;
const devices = (n: number) => ({ type: 'devices' as const, items: Array.from({ length: n }, (_, i) => ({ id: device(i), name: `PC-${i}` })) });
const organizations = [{ id: A, name: 'Acme' }, { id: B, name: 'Globex' }] as Organization[];
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

type Init = { method?: string; body?: string; orgIdOverride?: string | null; skipOrgIdInjection?: boolean };
/** Which organization a request names; undefined means "whatever the header shows". */
const askedFor = (url: string, init?: Init) => new URL(url, 'http://x').searchParams.get('orgId') ?? (init?.skipOrgIdInjection ? null : init?.orgIdOverride);
const calls = (path: string, method?: string) => (net.fetchWithAuth.mock.calls as Array<[string, Init | undefined]>)
  .filter(([url, init]) => url.startsWith(path) && init?.method === method);
const created = () => calls('/flows', 'POST').filter(([url]) => url === '/flows').map(([, init]) => JSON.parse(String(init!.body)));
let answer: (url: string, init?: Init) => Response | Promise<Response> | undefined = () => undefined;
const saved = (definition: unknown) => ({
  id: FLOW, slug: 's', name: 'Saved', status: 'draft', ownerScope: 'organization', orgId: A, partnerId: null, definition, definitionVersion: 1,
  preApprovalEligibility: {}, preApprovedStepIds: [], webhook: null, convertedFrom: null,
});
const validation = { valid: true, effectiveTier: 1, issues: [], steps: [] };

const choice = (over: Partial<FlowPrefill> = {}): FlowPrefill => ({
  owner: { scope: 'organization', orgId: A },
  script: { id: SCRIPT, name: 'Clean' },
  target: devices(3),
  flowName: 'Clean on 3 devices',
  from: '/devices#search=pc',
  ...over,
});
const put = (over: Partial<FlowPrefill> = {}, userId = ME) => {
  const key = putFlowPrefill(choice(over), { userId });
  window.history.replaceState(null, '', `/flows/new#from=@${key}`);
  return key;
};
const signIn = (user: { id?: string; canManagePartnerWide?: boolean } | null = { id: ME }) => useAuthStore.setState({ user: user as never });
const claims = (scope: 'partner' | 'organization') => { jwt.value = { status: 'resolved', claims: { scope, partnerId: 'p1', orgId: null } }; };
const header = (org: string | null) => act(async () => {
  if (org) useOrgStore.getState().selectOrganization(org);
  else useOrgStore.getState().selectAllOrgs();
});
/** Every part of the page goes, as with a reload: only the address and the storage stay. */
const reload = () => { cleanup(); render(<FlowEditorPage />); };
const open = async () => { render(<FlowEditorPage />); await screen.findByTestId('flow-prefill-notice'); };
const name = () => screen.findByTestId<HTMLInputElement>('flow-form-name');
const rename = async (value: string) => fireEvent.change(await name(), { target: { value } });
const tab = (id: 'form' | 'document') => fireEvent.click(screen.getByTestId(`flow-editor-tab-${id}`));
const text = () => screen.getByTestId<HTMLTextAreaElement>('mock-doc').value;
/** The document as the Document tab shows it. */
const documentNow = () => { tab('document'); const doc = JSON.parse(text()); tab('form'); return doc; };
const targetNow = () => documentNow().steps[0].input.target;
const save = () => fireEvent.click(screen.getByTestId('flow-editor-save'));
const asks = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
const goTo = (hash: string) => act(async () => { window.history.replaceState(null, '', `/flows/new${hash}`); window.dispatchEvent(new HashChangeEvent('hashchange')); });

beforeEach(() => {
  resetFlowLookups();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/flows/new');
  answer = () => undefined;
  may.write = true;
  claims('partner');
  signIn();
  nav.navigateTo.mockClear();
  useOrgStore.setState({ currentOrgId: A, allOrgs: false, organizations, organizationsLoaded: true, error: null, sites: [] });
  net.fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: Init) => {
    const special = await answer(url, init);
    if (special) return special;
    if (url === '/flows' && init?.method === 'POST') return json({ flow: saved(JSON.parse(String(init.body)).document), validation }, 201);
    if (url.startsWith('/flows/validate')) return json({ validation });
    if (url === `/flows/${FLOW}`) return json({ flow: saved(created()[0].document), validation });
    if (url.startsWith('/scripts')) return json({ data: [{ id: SCRIPT, orgId: null, name: 'Clean' }] });
    if (url.startsWith('/orgs/sites/')) return json({ id: SITE, orgId: A, timezone: 'Asia/Tokyo' });
    if (url.startsWith('/device-groups')) return json({ data: [{ id: GROUP, name: 'Kiosks', type: 'static' }] });
    if (url.startsWith('/devices/options')) {
      const ids = new URL(url, 'http://x').searchParams.get('includeIds')?.split(',') ?? [];
      const data = ids.map((id) => ({ id, hostname: `PC-${Number(id.slice(-12))}`, displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }));
      return json({ data, page: { nextCursor: null, returned: data.length, total: data.length, hasMore: false, observedAt: '' } });
    }
    return json({ data: [] });
  });
});

describe('the editor opened from a run dialog', () => {
  it('opens with owner, script, 200 devices, name and offline "wait"', async () => {
    put({ target: devices(200), flowName: 'Clean on 200 devices', parameters: { days: 7, deep: true }, runAs: 'user' });
    await open();
    expect(await name()).toHaveValue('Clean on 200 devices');
    await waitFor(() => expect(pickedEntity(screen.getByTestId('flow-form-action-0-script'))).toBe('Clean'));
    const doc = documentNow();
    expect(doc.triggers).toEqual([{ kind: 'schedule', cron: '0 2 * * *', timezone: browserZone }]);
    expect(doc.steps[0].input).toMatchObject({ scriptId: SCRIPT, whenOffline: 'queue', parameters: { days: 7, deep: true }, runAs: 'user', target: { type: 'devices' } });
    expect(doc.steps[0].input.target.deviceIds).toEqual(devices(200).items.map((d) => d.id));
    expect(screen.getByTestId('flow-prefill-notice')).toHaveTextContent('Clean on 200 devices');
    expect(created()).toEqual([]);
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A, document: { name: 'Clean on 200 devices' } });
    expect(created()[0].document.steps[0].input.target.deviceIds).toHaveLength(200);
  });

  it.each([['another organization', B], ['all organizations', null]])('keeps the devices when the header shows %s', async (_what, org) => {
    await header(org);
    put({ siteId: SITE });
    await open();
    expect(screen.getByTestId('flow-editor-org')).toHaveValue(A);
    // And when it changes while the page is open.
    await header(A);
    await header(B);
    expect(targetNow()).toEqual({ type: 'devices', deviceIds: devices(3).items.map((d) => d.id) });
    await waitFor(() => expect(calls('/flows/validate', 'POST').length).toBeGreaterThan(0));
    for (const [, init] of calls('/flows/validate', 'POST')) expect(JSON.parse(String(init!.body)).orgId).toBe(A);
    for (const path of ['/orgs/sites/', '/devices/options', '/device-groups']) {
      expect(calls(path).length, path).toBeGreaterThan(0);
      expect(new Set(calls(path).map(([url, init]) => askedFor(url, init))), path).toEqual(new Set([A]));
    }
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A });
    expect(created()[0]).not.toHaveProperty('ownerScope');
    expect(created()[0].document.steps[0].input.target.deviceIds).toHaveLength(3);
  });

  it('keeps the devices when the header finds its organization only after the page opened', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false });
    put();
    await open();
    await act(async () => useOrgStore.setState({ currentOrgId: B, organizations, organizationsLoaded: true }));
    expect(targetNow().deviceIds).toHaveLength(3);
    save();
    await waitFor(() => expect(created()[0]).toMatchObject({ orgId: A }));
  });

  it('a switch in the header keeps the address of the entry', async () => {
    const key = put();
    await open();
    expect(orgSwitchKeptHash()).toBe(`from=@${key}`);
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(orgSwitchKeptHash()).toBeNull();
  });

  it('a switch in the header keeps it also while the entry is still being opened', async () => {
    answer = (url) => (url.startsWith('/orgs/sites/') ? new Promise(() => {}) : undefined);
    const key = put({ siteId: SITE });
    render(<FlowEditorPage />);
    await waitFor(() => expect(calls('/orgs/sites/')).toHaveLength(1));
    expect(screen.queryByTestId('flow-prefill-notice')).toBeNull();
    expect(orgSwitchKeptHash()).toBe(`from=@${key}`);
  });

  it('a person of one organization keeps the devices of theirs, also while it is not known yet', async () => {
    claims('organization');
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false });
    put();
    await open();
    await header(A);
    expect(targetNow().deviceIds).toHaveLength(3);
  });

  it('a person of another organization does not get the devices into theirs', async () => {
    claims('organization');
    await header(B);
    put();
    await open();
    expect(targetNow()).toBeUndefined();
    save();
    expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
    expect(created()).toEqual([]);
  });

  it('the devices go when the person chooses another organization, and not before they confirm it', async () => {
    const key = put();
    await header(B);
    await open();
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: B } });
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(targetNow()).toBeUndefined();
    expect(readFlowPrefill(key, ME)?.draft).toMatchObject({ owner: { scope: 'organization', orgId: B }, edited: true });
    reload();
    await screen.findByTestId('flow-prefill-notice');
    expect(targetNow()).toBeUndefined();
    expect(asks()).toBe(true);
    save();
    expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
    expect(created()).toEqual([]);
  });

  it('the focus is on the time', async () => {
    put();
    await open();
    await waitFor(() => expect(screen.getByTestId('flow-form-trigger-0-cron')).toHaveFocus());
  });

  it('the link at the top leads back to the page the person came from', async () => {
    const key = put();
    await open();
    // With the key of the entry: the list ticks the devices again, as after the browser's Back.
    expect(screen.getByTestId('flow-editor-back')).toHaveAttribute('href', `/devices#search=pc&from=@${key}`);
    expect(screen.getByTestId('flow-editor-back')).toHaveTextContent('Back to the page you came from');
  });

  it('the link to a page that keeps no ticks has no key', async () => {
    put({ from: `/devices/${device(1)}#scripts` });
    await open();
    expect(screen.getByTestId('flow-editor-back')).toHaveAttribute('href', `/devices/${device(1)}#scripts`);
  });

  it('without automations:write there is no Save, and the notice does not speak of it', async () => {
    may.write = false;
    put();
    await open();
    expect(screen.queryByTestId('flow-editor-save')).toBeNull();
    expect(screen.queryByTestId('flow-editor-save-enable')).toBeNull();
    expect(await name()).toBeDisabled();
    expect(screen.getByTestId('flow-prefill-notice')).not.toHaveTextContent('Save and enable');
  });
});

describe('unsaved work and reload', () => {
  it('an untouched filled-in form leaves without a question; an edited one asks', async () => {
    put();
    await open();
    expect(asks()).toBe(false);
    await rename('Mine');
    expect(asks()).toBe(true);
    await rename('Clean on 3 devices');
    expect(asks()).toBe(false);
  });

  it('a reload shows it as opened', async () => {
    const key = put();
    await open();
    reload();
    expect(await name()).toHaveValue('Clean on 3 devices');
    expect(targetNow().deviceIds).toHaveLength(3);
    expect(asks()).toBe(false);
    expect(readFlowPrefill(key, ME)?.draft ?? { edited: false }).toMatchObject({ edited: false });
  });

  it('a reload shows the last edit and still asks, and the focus is left alone', async () => {
    put();
    await open();
    await rename('Mine');
    reload();
    expect(await name()).toHaveValue('Mine');
    expect(targetNow().deviceIds).toHaveLength(3);
    expect(asks()).toBe(true);
    expect(screen.getByTestId('flow-form-trigger-0-cron')).not.toHaveFocus();
    save();
    await waitFor(() => expect(created()[0]).toMatchObject({ orgId: A, document: { name: 'Mine' } }));
  });

  it('the Document tab keeps from, and a reload there shows the document', async () => {
    const key = put();
    await open();
    tab('document');
    expect(window.location.hash).toBe(`#document&from=@${key}`);
    reload();
    expect(JSON.parse((await screen.findByTestId<HTMLTextAreaElement>('mock-doc')).value).name).toBe('Clean on 3 devices');
    tab('form');
    expect(window.location.hash).toBe(`#form&from=@${key}`);
    expect(await name()).toHaveValue('Clean on 3 devices');
  });

  it('text that is not JSON survives a reload, and so does the way it was typed', async () => {
    put();
    await open();
    tab('document');
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: '{ "name": ' } });
    reload();
    expect(await screen.findByTestId('mock-doc')).toHaveValue('{ "name": ');
    expect(screen.getByTestId('flow-editor-save')).toBeDisabled();
    tab('form');
    expect(await screen.findByTestId('flow-editor-not-form-shaped')).toBeInTheDocument();
  });

  it('an organization that was taken away is asked for again, not taken from the entry', async () => {
    signIn({ id: ME, canManagePartnerWide: true });
    const key = put({ owner: { scope: 'partner' }, target: { type: 'groups', items: [{ id: GROUP, name: 'Kiosks' }] } });
    await open();
    fireEvent.click(screen.getByTestId('flow-editor-owner-org'));
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(readFlowPrefill(key, ME)?.draft).toMatchObject({ owner: null, edited: true });
    reload();
    expect(await screen.findByTestId('flow-editor-org')).toHaveValue('');
    expect(screen.getByTestId('flow-editor-owner-partner')).not.toBeChecked();
    expect(targetNow()).toBeUndefined();
    expect(asks()).toBe(true);
    save();
    expect(await screen.findByTestId('flow-editor-org-unset')).toBeInTheDocument();
    expect(created()).toEqual([]);
  });

  it('devices that went with a change of owner and back are unsaved work', async () => {
    signIn({ id: ME, canManagePartnerWide: true });
    const key = put();
    await open();
    fireEvent.click(screen.getByTestId('flow-editor-owner-partner'));
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    fireEvent.click(screen.getByTestId('flow-editor-owner-org'));
    expect(targetNow()).toBeUndefined();
    expect(asks()).toBe(true);
    expect(readFlowPrefill(key, ME)?.draft).toMatchObject({ owner: { scope: 'organization', orgId: A }, edited: true });
  });

  it('a browser that refuses to store a change does not hold the page up', async () => {
    put();
    await open();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    await rename('Mine');
    refuse.mockRestore();
    warn.mockRestore();
    expect(await name()).toHaveValue('Mine');
    save();
    await waitFor(() => expect(created()[0]).toMatchObject({ document: { name: 'Mine' } }));
  });
});

describe('the time zone', () => {
  const zone = () => documentNow().triggers[0].timezone;

  it('is the one of the site, read once for its organization', async () => {
    await header(B);
    put({ siteId: SITE });
    await open();
    expect(zone()).toBe('Asia/Tokyo');
    reload();
    await screen.findByTestId('flow-prefill-notice');
    expect(zone()).toBe('Asia/Tokyo');
    expect(calls('/orgs/sites/').map(([url, init]) => [url, init?.orgIdOverride])).toEqual([[`/orgs/sites/${SITE}`, A]]);
  });

  it.each([
    ['the read is refused', () => json({ error: 'no' }, 403)],
    ['the read fails', () => Promise.reject(new TypeError('offline'))],
    ['the site has none that is known', () => json({ id: SITE, orgId: A, timezone: 'Mars/Base' })],
  ])('is the one of the browser when %s', async (_why, reply) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    answer = (url) => (url.startsWith('/orgs/sites/') ? reply() : undefined);
    put({ siteId: SITE });
    await open();
    expect(zone()).toBe(browserZone);
    // Not kept: a reload asks the site again.
    answer = () => undefined;
    reload();
    await screen.findByTestId('flow-prefill-notice');
    expect(zone()).toBe('Asia/Tokyo');
    warn.mockRestore();
  });

  it('is not read without a site', async () => {
    put();
    await open();
    expect(calls('/orgs/sites/')).toEqual([]);
  });
});

describe('whose choice it is', () => {
  const GONE = 'The choice from the run dialog is no longer here.';

  it('an unknown key opens the blank editor and says so', async () => {
    window.history.replaceState(null, '', `/flows/new#from=@${'a1'.repeat(16)}`);
    render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-prefill-gone')).toHaveTextContent(GONE);
    expect(await name()).toHaveValue('');
    expect(screen.queryByTestId('flow-prefill-notice')).toBeNull();
    expect(screen.getByTestId('flow-editor-back')).toHaveAttribute('href', '/flows');
    expect(targetNow()).toBeUndefined();
  });

  it("so does another person's, which is deleted", async () => {
    const key = put({}, 'somebody-else');
    render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-prefill-gone')).toHaveTextContent(GONE);
    expect(await name()).toHaveValue('');
    expect(readFlowPrefill(key, 'somebody-else')).toBeNull();
  });

  it.each([
    ['the session is not known yet', () => { jwt.value = { status: 'unresolved' }; }],
    ['the person is not known yet', () => signIn(null)],
  ])('while %s it shows and says nothing, and keeps the entry', async (_what, before) => {
    before();
    const key = put();
    const { rerender } = render(<FlowEditorPage />);
    await act(async () => {});
    expect(screen.queryByTestId('flow-prefill-gone')).toBeNull();
    expect(screen.queryByTestId('flow-form-name')).toBeNull();
    expect(readFlowPrefill(key, ME)).not.toBeNull();
    claims('partner');
    act(() => signIn());
    rerender(<FlowEditorPage />);
    expect(await name()).toHaveValue('Clean on 3 devices');
  });

  it('what one person typed is never shown to the next in the same tab', async () => {
    put();
    await open();
    await rename('Mine');
    act(() => signIn({ id: 'user-2' }));
    expect(await screen.findByTestId('flow-prefill-gone')).toBeInTheDocument();
    expect(await name()).toHaveValue('');
  });

  it('another key in the address shows that entry, not the one before', async () => {
    const first = put();
    await open();
    await rename('Mine');
    const second = putFlowPrefill(choice({ owner: { scope: 'organization', orgId: B }, target: devices(1), flowName: 'Second' }), { userId: ME });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await goTo(`#from=@${second}`);
    // It would take unsaved work off the page: asked first, and the address goes back with "stay".
    expect(await name()).toHaveValue('Mine');
    expect(window.location.hash).toBe(`#from=@${first}`);
    confirm.mockReturnValue(true);
    await goTo(`#from=@${second}`);
    await waitFor(async () => expect(await name()).toHaveValue('Second'));
    expect(targetNow().deviceIds).toHaveLength(1);
    save();
    await waitFor(() => expect(created()[0]).toMatchObject({ orgId: B, document: { name: 'Second' } }));
    expect(readFlowPrefill(first, ME)?.draft?.text).toContain('Mine');
    confirm.mockRestore();
  });

  it('an address without a key shows the blank editor', async () => {
    put();
    await open();
    await goTo('');
    await waitFor(async () => expect(await name()).toHaveValue(''));
    expect(screen.queryByTestId('flow-prefill-notice')).toBeNull();
  });
});

describe('a partner-wide choice', () => {
  const partnerWide = () => put({ owner: { scope: 'partner' }, target: { type: 'groups', items: [{ id: GROUP, name: 'Kiosks' }] }, flowName: 'Clean on Kiosks' });

  it('selects the partner', async () => {
    signIn({ id: ME, canManagePartnerWide: true });
    partnerWide();
    await open();
    expect(screen.getByTestId('flow-editor-owner-partner')).toBeChecked();
    expect(targetNow()).toEqual({ type: 'groups', groupIds: [GROUP] });
    expect(asks()).toBe(false);
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ ownerScope: 'partner' });
    expect(created()[0]).not.toHaveProperty('orgId');
  });

  it.each([['both organizations', organizations], ['the only organization', [organizations[0]!]]])(
    'without that right it selects none, and the group goes with the organization the person chooses (%s)', async (_what, list) => {
      useOrgStore.setState({ organizations: list });
      partnerWide();
      await open();
      expect(screen.queryByTestId('flow-editor-owner-partner')).toBeNull();
      expect(screen.getByTestId('flow-editor-org')).toHaveValue('');
      expect(asks()).toBe(false);
      save();
      expect(await screen.findByTestId('flow-editor-org-unset')).toBeInTheDocument();
      expect(created()).toEqual([]);
      fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: A } });
      fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
      // The right is found out late: the person has chosen meanwhile, and that stays.
      act(() => signIn({ id: ME, canManagePartnerWide: true }));
      expect(screen.getByTestId('flow-editor-org')).toHaveValue(A);
      expect(targetNow()).toBeUndefined();
      save();
      expect(await screen.findByTestId('flow-editor-target-unset')).toBeInTheDocument();
      expect(created()).toEqual([]);
    });

  it('selects the partner once the right is known', async () => {
    partnerWide();
    await open();
    act(() => signIn({ id: ME, canManagePartnerWide: true }));
    expect(screen.getByTestId('flow-editor-owner-partner')).toBeChecked();
    expect(targetNow()).toEqual({ type: 'groups', groupIds: [GROUP] });
  });

  it('a person of one organization does not get the group into theirs', async () => {
    claims('organization');
    partnerWide();
    await open();
    expect(targetNow()).toBeUndefined();
  });
});

describe('saving', () => {
  const entries = () => Object.keys(window.sessionStorage).filter((slot) => slot.startsWith(FLOW_PREFILL_STORAGE_PREFIX));

  it('Save deletes the entry and changes the address to /flows/:id/edit', async () => {
    put();
    await open();
    await rename('Mine');
    save();
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledTimes(1));
    // In place of the address whose entry is gone, so that Back does not lead there.
    expect(nav.navigateTo).toHaveBeenCalledWith(`/flows/${FLOW}/edit`, { replace: true });
    expect(entries()).toEqual([]);
    expect(asks()).toBe(false);
    expect(created()).toHaveLength(1);
  });

  it('Save and enable does so too, and the stored flow stays on the page', async () => {
    put();
    await open();
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    expect(await screen.findByTestId('mock-enable')).toBeInTheDocument();
    expect(window.location.pathname + window.location.hash).toBe(`/flows/${FLOW}/edit`);
    expect(entries()).toEqual([]);
    expect(screen.queryByTestId('flow-prefill-notice')).toBeNull();
    // The address has no key any more, and a tab writes a new hash: still the stored flow.
    tab('document');
    await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(window.location.hash).toBe('#document');
    expect(JSON.parse(text()).name).toBe('Clean on 3 devices');
    expect(screen.queryByTestId('flow-prefill-gone')).toBeNull();
  });

  it('goes to the stored flow when only the enable step could not be opened', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    answer = (url) => (url === `/flows/${FLOW}` ? json({ error: 'boom' }, 500) : undefined);
    put();
    await open();
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    await waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith(`/flows/${FLOW}/edit`, { replace: true }));
    expect(entries()).toEqual([]);
    expect(created()).toHaveLength(1);
  });

  it('while it saves, leaving asks and a switch in the header does not open the choice again: one choice, one flow', async () => {
    let refuse = () => {};
    answer = (url, init) => (url === '/flows' && init?.method === 'POST'
      ? new Promise((resolve) => { refuse = () => resolve(json({ error: 'boom' }, 500)); }) : undefined);
    const key = put();
    await open();
    expect(asks()).toBe(false);
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(asks()).toBe(true);
    expect(orgSwitchKeptHash()).toBeNull();
    // Refused: nothing was made, so the choice is there again.
    await act(async () => refuse());
    await waitFor(() => expect(screen.getByTestId('flow-editor-save')).toBeEnabled());
    expect(asks()).toBe(false);
    expect(orgSwitchKeptHash()).toBe(`from=@${key}`);
  });

  it('an answer that comes after the person changed does not bring the first one back', async () => {
    let finish = () => {};
    answer = (url, init) => (url === '/flows' && init?.method === 'POST'
      ? new Promise((resolve) => { finish = () => resolve(json({ flow: saved(created()[0].document), validation }, 201)); }) : undefined);
    put();
    await open();
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    act(() => signIn({ id: 'user-2' }));
    expect(await screen.findByTestId('flow-prefill-gone')).toBeInTheDocument();
    await act(async () => finish());
    await rename('Theirs'); // any render
    expect(screen.queryByTestId('flow-prefill-notice')).toBeNull();
    expect(await name()).toHaveValue('Theirs');
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it('a failed save keeps the entry', async () => {
    answer = (url, init) => (url === '/flows' && init?.method === 'POST' ? json({ error: 'boom' }, 500) : undefined);
    put();
    await open();
    await rename('Mine');
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('flow-editor-save')).toBeEnabled());
    expect(entries()).toHaveLength(1);
    reload();
    expect(await name()).toHaveValue('Mine');
  });
});

it('without a key nothing is stored or said, and the page is the one of a new flow', async () => {
  render(<FlowEditorPage />);
  await rename('Nightly');
  tab('document');
  expect(window.location.hash).toBe('#document');
  expect(window.sessionStorage).toHaveLength(0);
  expect(screen.queryByTestId('flow-prefill-notice')).toBeNull();
  expect(screen.queryByTestId('flow-prefill-gone')).toBeNull();
  expect(calls('/orgs/sites/')).toEqual([]);
});

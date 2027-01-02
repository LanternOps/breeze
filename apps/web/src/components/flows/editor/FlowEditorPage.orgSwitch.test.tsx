/** A new flow and the organization in the header: the real store, the real form, only the network is replaced. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { expectEntityChoices, pickEntity, pickedEntity } from '../../configurationPolicies/featureTabs/entityPickerTestUtils';

const net = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', async () => ({ registerOrgIdProvider: vi.fn(), ...(await vi.importActual<object>('../../../stores/auth')), fetchWithAuth: net.fetchWithAuth }));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn().mockResolvedValue('soft') }));
vi.mock('@/lib/navigation', () => nav);
vi.mock('../../../stores/featuresStore', () => ({ useFlowsGate: () => ({ enabled: true, loaded: true }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', partnerId: 'p1', orgId: null } }),
  getJwtClaims: () => ({ scope: 'partner', partnerId: 'p1', orgId: null }),
}));

vi.mock('./FlowDocumentTab', () => ({
  FlowDocumentTab: ({ text, onChange }: { text: string; onChange: (text: string) => void }) =>
    <textarea data-testid="mock-doc" value={text} onChange={(e) => onChange(e.target.value)} />,
}));

import FlowEditorPage from './FlowEditorPage';
import { resetFlowLookups } from '../flowLookups';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore, type Organization } from '../../../stores/orgStore';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SHARED = '33333333-3333-4333-8333-333333333333';
const scriptOf = (org: string) => org.replace(/.$/, '9');
const DEVICE = '66666666-6666-4666-8666-666666666666';
const organizations = [{ id: A, name: 'Acme' }, { id: B, name: 'Globex' }] as Organization[];
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

/** Which organization a request asks for: named in the address, or pinned; undefined means "whatever the header shows". */
const askedFor = (url: string, init?: { orgIdOverride?: string | null; skipOrgIdInjection?: boolean }) =>
  new URL(url, 'http://x').searchParams.get('orgId') ?? (init?.skipOrgIdInjection ? null : init?.orgIdOverride);
let refuse: (path: string, org: unknown) => boolean = () => false;
const reads = (path: string) => net.fetchWithAuth.mock.calls
  .filter(([url, init]) => String(url).startsWith(path) && !init?.method).map(([url, init]) => askedFor(String(url), init));
const created = () => net.fetchWithAuth.mock.calls.filter(([url, init]) => url === '/flows' && init?.method === 'POST')
  .map(([url, init]) => ({ ...JSON.parse(String(init.body)), asked: askedFor(String(url), init) }));

const header = (org: string | null) => act(async () => {
  if (org) useOrgStore.getState().selectOrganization(org);
  else useOrgStore.getState().selectAllOrgs();
});
const right = (canManagePartnerWide: boolean) => useAuthStore.setState({ user: { canManagePartnerWide } as never });
const document_ = () => JSON.parse((screen.getByTestId('mock-doc') as HTMLTextAreaElement).value);

beforeEach(() => {
  resetFlowLookups();
  refuse = () => false;
  window.location.hash = '';
  right(false);
  useOrgStore.setState({ currentOrgId: A, allOrgs: false, organizations, organizationsLoaded: true, error: null, sites: [] });
  net.fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: { method?: string }) => {
    const org = askedFor(url, init as never);
    if (url === '/flows' && init?.method === 'POST') return json({ flow: { id: 'f1' }, validation: { valid: true, issues: [], steps: [] } }, 201);
    if (url.startsWith('/flows/validate')) return json({ validation: { valid: true, effectiveTier: 1, issues: [], steps: [] } });
    if (refuse(url, org)) return json({ error: 'no' }, 403);
    if (url.startsWith('/scripts')) {
      const own = (org ? [org] : [A, B]).map((id) => ({ id: scriptOf(id), orgId: id, name: 'Clean' }));
      return json({ data: [{ id: SHARED, orgId: null, name: 'Everywhere' }, ...own] });
    }
    if (url.startsWith('/devices/options')) {
      return json({ data: [{ id: DEVICE, hostname: 'PC-01', displayName: null, osType: 'windows', status: 'online', siteId: null, siteName: null }], page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '' } });
    }
    return json({ data: [] });
  });
});

const script = () => screen.getByTestId('flow-form-action-0-script');
/** The script's name is the same for each organization: its id tells which one was sent. */
const fill = async (name = 'Clean') => {
  fireEvent.change(await screen.findByTestId('flow-form-name'), { target: { value: 'Nightly' } });
  await pickEntity(script(), name);
};
const save = () => fireEvent.click(screen.getByTestId('flow-editor-save'));

describe('a new flow opened for one organization, and the header goes to another', () => {
  it.each([['without the partner-wide right', false], ['with it', true]])('stays with its own, says so, and saves to it (%s)', async (_who, may) => {
    right(may);
    render(<FlowEditorPage />);
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    expect(screen.queryByTestId('new-record-org-elsewhere')).toBeNull();
    net.fetchWithAuth.mockClear();
    resetFlowLookups();

    await header(B);
    expect(screen.getByTestId('new-record-org-elsewhere')).toHaveTextContent('Acme');
    expect(screen.getByTestId('flow-editor-org')).toHaveValue(A);
    expect(pickedEntity(script())).toBe('Clean');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); }); // the lists are read again
    await waitFor(() => expect(reads('/scripts')).toEqual([A]));
    expect(reads('/alerts/channels')).toEqual([A]);

    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A, asked: null });
    expect(created()[0]).not.toHaveProperty('ownerScope');
  });

  it('keeps the devices that were picked', async () => {
    render(<FlowEditorPage />);
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-manual'));
    fireEvent.click(await screen.findByLabelText(/PC-01/));
    await header(B);
    expect(screen.getByLabelText(/PC-01/)).toBeChecked();
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0].orgId).toBe(A);
    expect(created()[0].document.steps[0].input.target).toMatchObject({ type: 'devices', deviceIds: [DEVICE] });
  });

  it('reads devices and groups for its own organization', async () => {
    render(<FlowEditorPage />);
    await fill();
    await header(B);
    expect([...reads('/devices/options'), ...reads('/device-groups')]).toEqual([]);
    fireEvent.click(screen.getByTestId('flow-form-target-pick-manual'));
    await screen.findByLabelText(/PC-01/);
    expect(new Set(reads('/devices/options'))).toEqual(new Set([A]));
    expect(new Set(reads('/device-groups'))).toEqual(new Set([A]));
  });

  it('changes when the person changes it in the form: devices and scripts of the other are dropped', async () => {
    render(<FlowEditorPage />);
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-manual'));
    fireEvent.click(await screen.findByLabelText(/PC-01/));
    await header(B);
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: B } });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('flow-editor-org')).toHaveValue(A);
    expect(screen.getByLabelText(/PC-01/)).toBeChecked();
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: B } });
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(screen.queryByTestId('new-record-org-elsewhere')).toBeNull();
    expect(await screen.findByTestId('flow-form-target-unset')).toBeInTheDocument();
    await waitFor(() => expect(pickedEntity(script())).toBe('Select a script...'));
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: B });
  });

  it('does not save while a list cannot be read for it, and says so, with Retry', async () => {
    refuse = (url) => url.startsWith('/alerts/channels');
    render(<FlowEditorPage />);
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    fireEvent.click(screen.getByTestId('flow-form-add-notify')); // the flow uses the channels
    await header(B);
    expect(await screen.findByTestId('new-record-lists-failed')).toHaveTextContent('Acme');
    save();
    fireEvent.click(screen.getByTestId('flow-editor-save-enable'));
    expect(created()).toHaveLength(0);
    refuse = () => false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByTestId('new-record-lists-failed')).toBeNull());
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0].orgId).toBe(A);
  });

  it('does not save while the groups cannot be read for it', async () => {
    refuse = (url) => url.startsWith('/device-groups');
    render(<FlowEditorPage />);
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    await header(B);
    expect(await screen.findByTestId('new-record-lists-failed')).toBeInTheDocument();
    save();
    expect(created()).toHaveLength(0);
  });
});

describe('a new flow opened with all organizations in view', () => {
  it('does not take the organization the header goes to: it still asks', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<FlowEditorPage />);
    await fill('Everywhere');
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    await header(B);
    expect(screen.getByTestId('flow-editor-org')).toHaveValue('');
    save();
    expect(await screen.findByTestId('flow-editor-org-unset')).toBeInTheDocument();
    expect(created()).toHaveLength(0);
  });

  it('names the organization beside each script until one is chosen, then lists only those of the choice', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<FlowEditorPage />);
    await screen.findByTestId('flow-form-name');
    await expectEntityChoices(script(), ['Everywhere', 'Clean · Acme', 'Clean · Globex']);
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: B } });
    await expectEntityChoices(script(), ['Everywhere', 'Clean']);
    expect(reads('/scripts').at(-1)).toBe(B);
  });

  it.each([['siteId', true], ['orgId', true], ['groupId', true], ['osType', false]])('another organization and a filter on %s: unset is %s', async (field, unset) => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<FlowEditorPage />);
    await fill('Everywhere');
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: A } });
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const doc = document_();
    doc.steps[0].input.target = { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'x' }, { operator: 'OR', conditions: [{ field, operator: 'equals', value: 'v' }] }] } };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: B } });
    expect(screen.queryByTestId('target-owner-change') !== null).toBe(unset);
    if (unset) fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(document_().steps[0].input.target === undefined).toBe(unset);
    fireEvent.click(screen.getByTestId('flow-editor-tab-form'));
    expect((await screen.findByTestId('flow-form-target')).querySelector('[data-testid="flow-form-target-unset"]') !== null).toBe(unset);
  });
});

describe('a flow for all organizations, and the right to make one', () => {
  const partner = async () => {
    right(true);
    render(<FlowEditorPage />);
    await fill('Everywhere');
    fireEvent.click(screen.getByTestId('flow-editor-owner-partner'));
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
  };

  it('a right that is lost asks which organization it is for: the one in view is not taken', async () => {
    await partner();
    act(() => right(false));
    expect(screen.queryByTestId('flow-editor-owner-partner')).toBeNull();
    expect(screen.getByTestId('flow-editor-org')).toHaveValue('');
    save();
    expect(await screen.findByTestId('flow-editor-org-unset')).toBeInTheDocument();
    expect(created()).toHaveLength(0);
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: A } });
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A });
  });

  it('the groups of the partner go with it, and do not come back with the right', async () => {
    await partner();
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const doc = document_();
    doc.steps[0].input.target = { type: 'groups', groupIds: [SHARED] };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    act(() => right(false));
    expect(document_().steps[0].input).not.toHaveProperty('target');
    expect(document_().name).toBe('Nightly');
    act(() => right(true));
    expect(screen.getByTestId('flow-editor-owner-partner')).not.toBeChecked();
    expect(screen.getByTestId('flow-editor-org')).toHaveValue('');
  });

  it('while the right is not known nothing is dropped, and nothing is saved to the one in view', async () => {
    await partner();
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const doc = document_();
    doc.steps[0].input.target = { type: 'groups', groupIds: [SHARED] };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    act(() => useAuthStore.setState({ user: {} as never }));
    save();
    expect(await screen.findByTestId('flow-editor-org-unset')).toBeInTheDocument();
    expect(created()).toHaveLength(0);
    expect(document_()).toEqual(doc);
    act(() => right(true));
    expect(screen.getByTestId('flow-editor-owner-partner')).toBeChecked();
    expect(document_()).toEqual(doc);
  });

  it('an organization chosen while the right is not known does not get the groups of the partner', async () => {
    await partner();
    fireEvent.click(screen.getByTestId('flow-editor-tab-document'));
    const doc = document_();
    doc.steps[0].input.target = { type: 'groups', groupIds: [SHARED] };
    fireEvent.change(screen.getByTestId('mock-doc'), { target: { value: JSON.stringify(doc) } });
    act(() => useAuthStore.setState({ user: {} as never }));
    fireEvent.change(screen.getByTestId('flow-editor-org'), { target: { value: A } });
    fireEvent.click(await screen.findByTestId('target-owner-change-confirm'));
    expect(screen.getByTestId('flow-editor-org')).toHaveValue(A);
    expect(document_().steps[0].input).not.toHaveProperty('target');
  });
});

describe('who a new flow is for, while that is not known', () => {
  const fresh = { currentOrgId: null, allOrgs: false, organizations: [], organizationsLoaded: false };

  it('is never "all organizations" without a choice: the header picks its organization after the page opened', async () => {
    right(true);
    useOrgStore.setState(fresh);
    render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-editor-owner-partner')).not.toBeChecked();
    await act(async () => useOrgStore.setState({ currentOrgId: A, organizations, organizationsLoaded: true }));
    expect(screen.getByTestId('flow-editor-owner-org')).toBeChecked();
    await fill();
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ orgId: A });
    expect(created()[0]).not.toHaveProperty('ownerScope');
  });

  it('with all organizations in view it asks, and Save waits for the answer', async () => {
    right(true);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    render(<FlowEditorPage />);
    await fill('Everywhere');
    fireEvent.click(screen.getByTestId('flow-form-target-pick-all'));
    save();
    expect(await screen.findByTestId('flow-editor-owner-unset')).toBeInTheDocument();
    expect(created()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('flow-editor-owner-partner'));
    await header(B); // chosen in the form: the header does not change it
    save();
    await waitFor(() => expect(created()).toHaveLength(1));
    expect(created()[0]).toMatchObject({ ownerScope: 'partner', asked: null });
    expect(created()[0]).not.toHaveProperty('orgId');
  });

  it('says that the organizations are loading', async () => {
    useOrgStore.setState(fresh);
    render(<FlowEditorPage />);
    expect(await screen.findByTestId('flow-editor-org')).toHaveTextContent('Loading');
    await act(async () => useOrgStore.setState({ allOrgs: true, organizations, organizationsLoaded: true }));
    expect(screen.getByTestId('flow-editor-org')).toHaveTextContent('Choose an organization');
  });
});

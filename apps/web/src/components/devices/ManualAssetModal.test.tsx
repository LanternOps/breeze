import { hashAsks, expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import ManualAssetModal from './ManualAssetModal';
import type { Device } from './deviceTypes';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const sessionExpiredMock = vi.mocked(handleSessionExpired);
const toastMock = vi.mocked(showToast);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const ORG_ID = 'aaaaaaaa-1111-1111-1111-111111111111';
const SITE_ID = 'bbbbbbbb-1111-1111-1111-111111111111';

const ORGS = [{ id: ORG_ID, name: 'Acme Corp' }];
const ONE_SITE = [{ id: SITE_ID, name: 'HQ', orgId: ORG_ID }];
const TWO_SITES = [
  { id: SITE_ID, name: 'HQ', orgId: ORG_ID },
  { id: 'cccccccc-1111-1111-1111-111111111111', name: 'Branch', orgId: ORG_ID },
];

const EXISTING: Device = {
  id: 'dddddddd-1111-1111-1111-111111111111',
  deviceClass: 'manual',
  hostname: 'spare-laptop',
  displayName: 'Spare Laptop',
  os: '' as Device['os'],
  osVersion: '',
  status: 'unknown',
  cpuPercent: 0,
  ramPercent: 0,
  lastSeen: '',
  orgId: ORG_ID,
  orgName: 'Acme Corp',
  siteId: SITE_ID,
  siteName: 'HQ',
  agentVersion: '',
  tags: ['loaner'],
  serialNumber: 'SN-1',
  assetTag: 'TAG-1',
  location: 'Closet B',
  linkedDeviceId: null,
  linkedDiscoveredAssetId: null,
  notes: 'Some notes',
};

function renderModal(overrides?: Partial<Parameters<typeof ManualAssetModal>[0]>) {
  const onClose = overrides?.onClose ?? vi.fn();
  const onSaved = overrides?.onSaved ?? vi.fn();
  render(
    <ManualAssetModal
      isOpen
      onClose={onClose}
      onSaved={onSaved}
      organizationId={overrides?.organizationId ?? ORG_ID}
      orgs={overrides?.orgs ?? ORGS}
      sites={overrides?.sites ?? ONE_SITE}
      existing={overrides?.existing ?? null}
      linkableDevices={overrides?.linkableDevices ?? []}
      readOnly={overrides?.readOnly}
    />,
  );
  return { onClose, onSaved };
}

beforeEach(() => {
  fetchMock.mockReset();
  sessionExpiredMock.mockReset();
  toastMock.mockReset();
  fetchMock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/contacts')) return jsonResponse({ data: [] });
    return jsonResponse({ id: 'new-id' }, true, 201);
  });
});

describe('ManualAssetModal — create', () => {
  it('Name is required — Create stays disabled until a name is entered', () => {
    renderModal();
    expect(screen.getByTestId('manual-asset-submit')).toBeDisabled();
    fireEvent.change(screen.getByTestId('manual-asset-name'), { target: { value: 'Spare phone' } });
    expect(screen.getByTestId('manual-asset-submit')).not.toBeDisabled();
  });

  it('defaults Site to the org\'s only site when there is exactly one', () => {
    renderModal({ sites: ONE_SITE });
    expect(screen.getByTestId('manual-asset-site')).toHaveValue(SITE_ID);
  });

  it('leaves Site unselected when the org has more than one', () => {
    renderModal({ sites: TWO_SITES });
    expect(screen.getByTestId('manual-asset-site')).toHaveValue('');
  });

  it('submit POSTs to /devices/manual via runAction (fetchWithAuth)', async () => {
    renderModal({ sites: ONE_SITE });
    fireEvent.change(screen.getByTestId('manual-asset-name'), { target: { value: 'Spare phone' } });
    fireEvent.click(screen.getByTestId('manual-asset-submit'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u]) => String(u) === '/devices/manual');
      expect(call).toBeDefined();
    });
    const [, init] = fetchMock.mock.calls.find(([u]) => String(u) === '/devices/manual')!;
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ orgId: ORG_ID, siteId: SITE_ID, name: 'Spare phone' });
  });
});

describe('ManualAssetModal — the organization', () => {
  const MANY = Array.from({ length: 12 }, (_, i) => ({ id: `org-${i}`, name: `Customer ${i}` }));
  const MANY_SITES = MANY.flatMap(({ id }) => ['a', 'b'].map((s) => ({ id: `${id}-${s}`, name: `${id} ${s}`, orgId: id })));
  const fleet = (props: Partial<Parameters<typeof ManualAssetModal>[0]>) =>
    render(<ManualAssetModal isOpen onClose={vi.fn()} onSaved={vi.fn()} organizationId={null} orgs={MANY} sites={MANY_SITES} existing={null} linkableDevices={[]} {...props} />);

  it('is found by its name; the same one again keeps the site, another one empties it', () => {
    fleet({});
    const field = screen.getByLabelText('Organization');
    const choose = (id: string) => {
      fireEvent.click(field);
      fireEvent.click(screen.getByTestId(`manual-asset-org-option-${id}`));
    };
    choose('org-7');
    expect(field).toHaveTextContent('Customer 7');
    fireEvent.change(screen.getByTestId('manual-asset-site'), { target: { value: 'org-7-b' } });
    choose('org-7');
    expect(screen.getByTestId('manual-asset-site')).toHaveValue('org-7-b');
    choose('org-8');
    expect(screen.getByTestId('manual-asset-site')).toHaveValue('');
  });

  it('has one label, also where it is locked, and never shows an id', () => {
    const { unmount } = fleet({ organizationId: 'org-3' });
    expect(screen.getAllByText('Organization')).toHaveLength(1);
    expect(screen.getByLabelText('Organization')).toHaveValue('Customer 3');
    unmount();
    act(() => useOrgStore.setState({ organizationsLoaded: true }));
    fleet({ organizationId: 'gone' });
    expect(screen.getByLabelText('Organization')).toHaveValue('Unknown organization');
  });

  it('is named by the list of the header, or is still read, while the page has no list yet', () => {
    act(() => useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: null }));
    fleet({ organizationId: 'org-3', orgs: [] });
    const field = screen.getByLabelText('Organization');
    expect(field).toHaveValue('Loading…');
    act(() => useOrgStore.setState({ organizations: MANY as never, organizationsLoaded: true }));
    expect(field).toHaveValue('Customer 3');
    act(() => useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: 'failed' }));
    expect(field).toHaveValue('Unknown organization');
  });
});

describe('ManualAssetModal — edit + link control', () => {
  it('the link control is on the modal\'s primary surface, not behind a tab', () => {
    renderModal({ existing: EXISTING, sites: ONE_SITE });
    // No tab-switch interaction — the section is visible immediately.
    expect(screen.getByTestId('manual-asset-link-section')).toBeVisible();
    expect(screen.getByTestId('manual-asset-link-device-select')).toBeInTheDocument();
  });

  it('links to a device the list behind it never loaded: the server searches in the organization', async () => {
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== '/devices/query') return jsonResponse({ data: [], success: true });
      const query = JSON.parse(String(init?.body));
      const found = query.class === 'agent' && query.search === 'far';
      return jsonResponse({
        data: found ? [{ rowId: 'agent:far-1', id: 'far-1', class: 'agent', hostname: 'far-away' }] : [{ rowId: 'x:1', id: '1', class: query.class, hostname: 'near' }],
        pagination: { page: 1, pageSize: 25, total: found ? 1 : 140 },
      });
    });
    renderModal({ existing: EXISTING, sites: ONE_SITE });
    // Says what it leaves out.
    await waitFor(() => expect(screen.getByTestId('manual-asset-link-device-note')).toHaveTextContent('Shows 1 of 140'));
    fireEvent.change(screen.getByTestId('manual-asset-link-device-search'), { target: { value: 'far' } });
    await screen.findByRole('option', { name: 'far-away' });
    const scopes = fetchMock.mock.calls.filter(([u]) => String(u) === '/devices/query').map(([, init]) => JSON.parse(String(init?.body)).scope);
    expect(scopes.every((scope) => scope.orgIds.length === 1 && scope.orgIds[0] === ORG_ID)).toBe(true);
    expect(scopes.every((scope) => scope.siteIds?.length === 1 && scope.siteIds[0] === EXISTING.siteId)).toBe(true);
    fireEvent.change(screen.getByTestId('manual-asset-link-device-select'), { target: { value: 'far-1' } });
    fireEvent.click(screen.getByTestId('manual-asset-link-device-button'));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u, init]) => String(u).includes('/link') && init?.method === 'POST');
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ deviceId: 'far-1' });
    });
  });

  it('looks at the saved site of the asset, not at one that is only chosen in the form', async () => {
    renderModal({ existing: EXISTING, sites: TWO_SITES });
    const scopes = () => fetchMock.mock.calls.filter(([u]) => String(u) === '/devices/query').map(([, init]) => JSON.parse(String(init?.body)).scope);
    await waitFor(() => expect(scopes()).toHaveLength(2));
    const other = TWO_SITES.find((site) => site.id !== EXISTING.siteId)!;
    fireEvent.change(screen.getByTestId('manual-asset-site'), { target: { value: other.id } });
    fireEvent.change(screen.getByTestId('manual-asset-link-device-search'), { target: { value: 'far' } });
    await waitFor(() => expect(scopes()).toHaveLength(3));
    expect(scopes().map((scope) => scope.siteIds)).toEqual([[EXISTING.siteId], [EXISTING.siteId], [EXISTING.siteId]]);
  });

  it('says that the list could not be read, and reads it again', async () => {
    let refuse = true;
    fetchMock.mockImplementation(async (input: string | URL | Request) =>
      String(input) === '/devices/query' && refuse
        ? jsonResponse({}, false, 500)
        : jsonResponse({ data: [], pagination: { page: 1, pageSize: 25, total: 0 } }));
    renderModal({ existing: EXISTING, sites: ONE_SITE });
    const note = screen.getByTestId('manual-asset-link-asset-note');
    await waitFor(() => expect(note).toHaveTextContent('could not be read'));
    refuse = false;
    fireEvent.click(within(note).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(note).toHaveTextContent('No match at this asset’s site.'));
  });

  it('shows "Linked to" and an Unlink button when already linked', () => {
    const linkedTarget: Device = { ...EXISTING, id: 'agent-1', deviceClass: 'agent', hostname: 'win-box', displayName: undefined };
    renderModal({
      existing: { ...EXISTING, linkedDeviceId: 'agent-1' },
      sites: ONE_SITE,
      linkableDevices: [linkedTarget],
    });
    expect(screen.getByText(/win-box/)).toBeInTheDocument();
    expect(screen.getByTestId('manual-asset-unlink-button')).toBeInTheDocument();
  });

  it('pre-fills the form from the existing asset', () => {
    renderModal({ existing: EXISTING, sites: ONE_SITE });
    expect(screen.getByTestId('manual-asset-name')).toHaveValue('Spare Laptop');
    expect(screen.getByTestId('manual-asset-serial')).toHaveValue('SN-1');
    expect(screen.getByTestId('manual-asset-tag')).toHaveValue('TAG-1');
    expect(screen.getByTestId('manual-asset-location')).toHaveValue('Closet B');
  });
});

// #13578: DevicesPage keeps this modal mounted while closed. The contacts read
// must wait for the modal to open, or every Devices page load asks for the
// org's contacts (a 403 for a caller without organizations:read).
describe('ManualAssetModal — read-only (#14340)', () => {
  it('shows the record with no field to change and nothing to save or link', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ data: [{ id: 'c-1', name: 'Dana', email: null }] }));
    renderModal({ existing: { ...EXISTING, assignedContactId: 'c-1' }, readOnly: true });
    expect(screen.getByRole('heading', { name: 'Manual asset' })).toBeInTheDocument();
    for (const field of ['name', 'site', 'type', 'serial', 'notes', 'contact-search']) {
      expect(screen.getByTestId(`manual-asset-${field}`)).toBeDisabled();
    }
    expect(screen.getByTestId('manual-asset-notes')).toHaveValue('Some notes');
    await waitFor(() => expect(screen.getByTestId('manual-asset-contact-search')).toHaveValue('Dana'));
    expect(screen.queryByTestId('manual-asset-submit')).toBeNull();
    expect(screen.queryByTestId('manual-asset-link-section')).toBeNull();
  });

  it('names the linked device without an Unlink button', () => {
    const linkedTarget: Device = { ...EXISTING, id: 'agent-1', deviceClass: 'agent', hostname: 'win-box', displayName: undefined };
    renderModal({ existing: { ...EXISTING, linkedDeviceId: 'agent-1' }, linkableDevices: [linkedTarget], readOnly: true });
    expect(screen.getByTestId('manual-asset-link-section')).toHaveTextContent('win-box');
    expect(screen.queryByTestId('manual-asset-unlink-button')).toBeNull();
  });
});

describe('ManualAssetModal — contacts load only when open', () => {
  function element(isOpen: boolean) {
    return (
      <ManualAssetModal
        isOpen={isOpen}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        organizationId={ORG_ID}
        orgs={ORGS}
        sites={ONE_SITE}
        existing={null}
        linkableDevices={[]}
      />
    );
  }
  const contactCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/contacts'));

  it('makes no contacts request while closed', async () => {
    render(element(false));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(contactCalls()).toHaveLength(0);
  });

  it('loads the org contacts once it opens', async () => {
    const { rerender } = render(element(false));
    rerender(element(true));
    await waitFor(() => expect(contactCalls()).toHaveLength(1));
    expect(String(contactCalls()[0]![0])).toBe(`/orgs/organizations/${ORG_ID}/contacts?limit=200`);
  });
});

describe('ManualAssetModal asks before it closes', () => {
  const window = (named: string, onClose: unknown) => ({ named, onClose: onClose as Mock, cancel: () => screen.getByRole('button', { name: 'Cancel' }) });
  const type = (field: string, value: string) => fireEvent.change(screen.getByTestId(`manual-asset-${field}`), { target: { value } });
  const answerLink = (link: () => Response | Promise<Response>) => fetchMock.mockImplementation(async (input: string | URL | Request) => {
    if (String(input).endsWith('/link')) return link();
    if (String(input) !== '/devices/query') return jsonResponse({ data: [] });
    return jsonResponse({ data: [{ rowId: 'agent:a-1', id: 'a-1', class: 'agent', hostname: 'near' }], pagination: { page: 1, pageSize: 25, total: 1 } });
  });
  const link = async () => {
    await within(screen.getByTestId('manual-asset-link-device-select')).findByRole('option', { name: 'near' });
    type('link-device-select', 'a-1');
    fireEvent.click(screen.getByTestId('manual-asset-link-device-button'));
  };

  it('with something typed; the only site and a search for a contact do not count', async () => {
    const { onClose } = renderModal();
    const w = window('Add manual asset', onClose);
    expect(screen.getByTestId('manual-asset-site')).toHaveValue(SITE_ID);
    type('contact-search', 'dan');
    fireEvent.keyDown(screen.getByTestId('manual-asset-contact-search'), { key: 'Tab' });
    expectClosesFreely(w);
    type('notes', 'In the cellar');
    await expectAsks(w);
  });

  it('with a changed asset, and not with an unchanged one', async () => {
    const { onClose } = renderModal({ existing: EXISTING });
    const w = window('Edit manual asset', onClose);
    expectClosesFreely(w);
    type('location', 'Closet C');
    await expectAsks(w);
    type('location', 'Closet B');
    expectClosesFreely(w);
  });

  it('stays while it saves, keeps the text after a refusal, and closes without a question after the save', async () => {
    const { onClose } = renderModal({ existing: EXISTING });
    const w = window('Edit manual asset', onClose);
    type('location', 'Closet C');
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'No' }, false));
    fireEvent.click(screen.getByTestId('manual-asset-submit'));
    expectStays(w);
    await waitFor(() => expect(screen.getByTestId('manual-asset-submit')).not.toHaveAttribute('aria-disabled'));
    expect(screen.getByTestId('manual-asset-location')).toHaveValue('Closet C');
    fireEvent.click(screen.getByTestId('manual-asset-submit'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(pageAsks()).toBe(false);
  });

  it('a link closes it, and asks first for what was typed below, also while the link was made', async () => {
    let answer = (_: Response) => {};
    answerLink(() => new Promise((resolve) => { answer = resolve; }));
    const { onClose, onSaved } = renderModal({ existing: EXISTING });
    await link();
    type('location', 'Closet C');
    await act(async () => answer(jsonResponse({ success: true })));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    // Who stays sees the link, and cannot make a second one.
    fireEvent.keyDown(screen.getByTestId('settings-discard-dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
    expect(screen.getByTestId('manual-asset-unlink-button')).toBeInTheDocument();
    expect(screen.queryByTestId('manual-asset-link-device-button')).toBeNull();
    expect(screen.getByTestId('manual-asset-location')).toHaveValue('Closet C');
  });

  it('a link closes it at once when nothing was typed', async () => {
    answerLink(() => jsonResponse({ success: true }));
    const { onClose } = renderModal({ existing: EXISTING });
    await link();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });
});

describe('ManualAssetModal and the address', () => {
  const type = () => fireEvent.change(screen.getByTestId('manual-asset-notes'), { target: { value: 'In the cellar' } });

  it('Back out of a new asset asks', async () => {
    renderModal();
    type();
    expect(await hashAsks('add-manual-asset', 'page=2')).toBe(true);
    expect(await hashAsks('add-manual-asset&page=2', 'add-manual-asset')).toBe(false);
  });

  it('an asset opened from the list has no address and stays open', async () => {
    renderModal({ existing: EXISTING });
    type();
    expect(await hashAsks('page=2', 'page=1')).toBe(false);
  });
});

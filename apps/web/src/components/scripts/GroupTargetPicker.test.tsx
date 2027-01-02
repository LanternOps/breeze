import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import GroupTargetPicker, { type GroupSelectionSummary } from './GroupTargetPicker';
import { fetchWithAuth } from '../../stores/auth';

const authState = vi.hoisted(() => ({
  user: null as null | { canManagePartnerWide?: boolean },
  tokens: null as null | { accessToken: string },
  /** The organization selected in the header, as fetchWithAuth would inject it. */
  ambientOrgId: null as string | null,
}));

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  getAmbientOrgId: () => authState.ambientOrgId,
  useAuthStore: (selector: (state: typeof authState) => unknown) => selector(authState),
}));

/** An access token carrying `scope` (unsigned: the client only decodes it). */
const tokenWithScope = (scope: 'partner' | 'system' | 'organization') =>
  ({ accessToken: `x.${btoa(JSON.stringify({ scope, partnerId: scope === 'partner' ? 'p-1' : null, orgId: null }))}.y` });

const fetchMock = vi.mocked(fetchWithAuth);
const PREVIEW_URL = '/scripts/group-target/preview';

const groups = [
  { id: 'g-static', name: 'Front desk', type: 'static', filterFieldsUsed: [], deviceCount: 2, siteId: null },
  { id: 'g-dyn', name: 'Windows servers', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 3, siteId: null },
];

const members: Record<string, Array<{ deviceId: string; hostname: string; status: string; osType: string }>> = {
  'g-static': [
    { deviceId: 'd-1', hostname: 'ws-01', status: 'online', osType: 'windows' },
    { deviceId: 'd-2', hostname: 'mac-01', status: 'online', osType: 'macos' },
  ],
  'g-dyn': [
    { deviceId: 'd-1', hostname: 'ws-01', status: 'online', osType: 'windows' },
    { deviceId: 'd-3', hostname: 'srv-01', status: 'offline', osType: 'windows' },
    { deviceId: 'd-4', hostname: 'srv-02', status: 'online', osType: 'windows' },
  ],
};

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The body of a preview request: which groups it names. */
const previewedIds = (init?: RequestInit) =>
  (JSON.parse(String(init?.body)) as { target: { groupIds: string[] } }).target.groupIds;

/** The server's preview of these groups: every member once, unless the test says otherwise. */
function preview(groupIds: string[], part: Record<string, unknown> = {}) {
  const count = new Set(groupIds.flatMap((id) => (members[id] ?? []).map((row) => row.deviceId))).size;
  return {
    data: {
      count,
      previewDigest: 'a'.repeat(64),
      maxTargets: 500,
      groups: groupIds.map((groupId) => {
        const memberCount = (members[groupId] ?? []).length;
        return { groupId, count: memberCount, refused: false, execution: { source: 'members', memberCount } };
      }),
      organizations: [],
      osTypes: [],
      outsideSites: 0,
      ...part,
    },
  };
}

function installFetch(overrides: { listStatus?: number; preview?: Record<string, unknown> } = {}) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === PREVIEW_URL) return respond(preview(previewedIds(init), overrides.preview));
    if (url.startsWith('/device-groups?') || url === '/device-groups') {
      if (overrides.listStatus) return respond({ error: 'nope' }, overrides.listStatus);
      return respond({ data: groups });
    }
    const match = url.match(/^\/device-groups\/([^/]+)\/devices/);
    if (match) {
      const rows = members[match[1]!] ?? [];
      return respond({ data: rows, total: rows.length });
    }
    return respond({}, 404);
  });
}

function Harness({ onSummary, orgId }: { onSummary?: (s: GroupSelectionSummary) => void; orgId?: string }) {
  const [selected, setSelected] = useState<string[]>([]);
  return (
    <GroupTargetPicker
      orgId={orgId}
      scriptOsTypes={['windows']}
      selectedIds={selected}
      onSelectedIdsChange={setSelected}
      onSummaryChange={onSummary}
    />
  );
}

describe('GroupTargetPicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installFetch();
  });

  it('lists groups, flags dynamic ones, and scopes the list to the org when given', async () => {
    render(<Harness orgId="11111111-1111-4111-8111-111111111111" />);
    expect(await screen.findByText('Front desk')).toBeTruthy();
    expect(screen.getByText('Windows servers')).toBeTruthy();
    expect(screen.getByTestId('group-dynamic-g-dyn')).toBeTruthy();
    expect(screen.queryByTestId('group-dynamic-g-static')).toBeNull();
    expect(fetchMock.mock.calls[0]![0]).toBe('/device-groups?orgId=11111111-1111-4111-8111-111111111111');
  });

  it('reports the deduplicated member count, OS-compatible count and offline count', async () => {
    const onSummary = vi.fn();
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    fireEvent.click(screen.getByTestId('group-checkbox-g-dyn'));

    await waitFor(() => {
      const last = onSummary.mock.calls.at(-1)![0] as GroupSelectionSummary;
      expect(last.status).toBe('ready');
      // d-1 is in both groups: 4 unique devices, not 5.
      expect(last.uniqueDevices).toBe(4);
      // windows only: d-1, d-3, d-4 (the macOS device is excluded).
      expect(last.compatibleDevices).toBe(3);
      expect(last.offlineCompatible).toBe(1);
      expect(last.deviceLabels.get('d-3')).toBe('srv-01');
      expect(last.groupNames.get('g-dyn')).toBe('Windows servers');
    });
    expect(screen.getByTestId('group-summary').textContent).toContain('4');
  });

  it('says so when member counts cannot be loaded instead of implying a size', async () => {
    const onSummary = vi.fn();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/device-groups?') || url === '/device-groups') return respond({ data: groups });
      return respond({ error: 'boom' }, 500);
    });
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    await waitFor(() => {
      expect((onSummary.mock.calls.at(-1)![0] as GroupSelectionSummary).status).toBe('error');
    });
    expect(screen.getByTestId('group-summary-error')).toBeTruthy();
  });

  it('retries a failed member count and recovers to a ready summary', async () => {
    const onSummary = vi.fn();
    let failMembers = true;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === PREVIEW_URL) return respond(preview(previewedIds(init)));
      if (url.startsWith('/device-groups?') || url === '/device-groups') return respond({ data: groups });
      const match = url.match(/^\/device-groups\/([^/]+)\/devices/);
      if (match && failMembers) return respond({ error: 'boom' }, 500);
      const rows = members[match![1]!] ?? [];
      return respond({ data: rows, total: rows.length });
    });
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    const retry = await screen.findByTestId('group-summary-error');
    failMembers = false;
    fireEvent.click(retry.querySelector('button')!);
    await waitFor(() => {
      const last = onSummary.mock.calls.at(-1)![0] as GroupSelectionSummary;
      expect(last.status).toBe('ready');
      expect(last.uniqueDevices).toBe(2);
    });
    expect(screen.queryByTestId('group-summary-error')).toBeNull();
  });

  const lastSummary = (onSummary: ReturnType<typeof vi.fn>) => onSummary.mock.calls.at(-1)![0] as GroupSelectionSummary;

  it("shows the server's number when the member lists would give another", async () => {
    const onSummary = vi.fn();
    installFetch({ preview: { count: 2 } });
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-dyn'));
    await waitFor(() => expect(lastSummary(onSummary).status).toBe('ready'));
    // Three members: which of them the server takes is not known, so nothing is said of them.
    await screen.findByTestId('group-summary');
    expect(lastSummary(onSummary)).toMatchObject({ uniqueDevices: 2, compatibleDevices: null, offlineCompatible: null, maxTargets: 500, overLimit: false });
    expect(screen.getByTestId('group-summary').textContent).not.toMatch(/can run this script|offline/);
    expect(screen.getByTestId('group-summary').textContent).toContain('2 unique device');
  });

  it("takes the limit from the server's answer", async () => {
    const onSummary = vi.fn();
    installFetch({ preview: { count: 41, maxTargets: 40, previewDigest: null } });
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-dyn'));
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ status: 'ready', uniqueDevices: 41, maxTargets: 40, overLimit: true }));
  });

  it('is not over the limit at exactly the limit', async () => {
    const onSummary = vi.fn();
    installFetch({ preview: { count: 40, maxTargets: 40 } });
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-dyn'));
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ status: 'ready', overLimit: false }));
  });

  it('shows the last number only after the server answered for the new selection', async () => {
    const onSummary = vi.fn();
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    await screen.findByTestId('group-summary');
    fireEvent.click(screen.getByTestId('group-checkbox-g-dyn'));
    expect(screen.queryByTestId('group-summary')).toBeNull();
    expect(lastSummary(onSummary).status).toBe('loading');
  });

  it('says that the number could not be read when only the preview fails, and retries it', async () => {
    const onSummary = vi.fn();
    installFetch();
    const base = fetchMock.getMockImplementation()!;
    let failPreview = true;
    fetchMock.mockImplementation(async (url, init) =>
      url === PREVIEW_URL && failPreview ? respond({ error: 'Not found' }, 404) : base(url, init));
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    const retry = await screen.findByTestId('group-summary-retry');
    // The run stays possible, as with a member list that could not be read.
    expect(lastSummary(onSummary)).toMatchObject({ status: 'error', allSkipped: false, overLimit: false });
    failPreview = false;
    fireEvent.click(retry);
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ status: 'ready', uniqueDevices: 2 }));
    // The member list had been read and is not read again.
    expect(fetchMock.mock.calls.filter(([url]) => url === '/device-groups/g-static/devices')).toHaveLength(1);
  });

  it('says nothing of the devices of a reviewed group, also when the lists give the same number', async () => {
    const onSummary = vi.fn();
    installFetch({ preview: { count: 3, groups: [{ groupId: 'g-dyn', count: 3, refused: false, execution: { source: 'admissions', memberCount: 3, admitted: 3, proposed: 0 } }] } });
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-dyn'));
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ status: 'ready', uniqueDevices: 3, compatibleDevices: null, offlineCompatible: null }));
  });

  it('does not say that a removed device runs the script', async () => {
    const onSummary = vi.fn();
    installFetch();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => url === '/device-groups/g-dyn/devices'
      ? respond({ data: members['g-dyn']!.map((row) => (row.deviceId === 'd-1' ? { ...row, status: 'decommissioned' } : row)) })
      : base(url, init));
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-dyn'));
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ uniqueDevices: 3, compatibleDevices: 2, offlineCompatible: 1 }));
  });

  it("keeps the server's answer when a member list fails, and retries the list", async () => {
    const onSummary = vi.fn();
    installFetch({ preview: { count: 41, maxTargets: 40, previewDigest: null, outsideSites: 3 } });
    const base = fetchMock.getMockImplementation()!;
    let fail = true;
    fetchMock.mockImplementation(async (url, init) =>
      fail && url === '/device-groups/g-static/devices' ? respond({ error: 'boom' }, 500) : base(url, init));
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    const retry = await screen.findByTestId('group-summary-retry');
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({
      status: 'ready', uniqueDevices: 41, overLimit: true, compatibleDevices: null, offlineCompatible: null,
    }));
    expect(screen.getByTestId('group-summary').textContent).toContain('41 unique device');
    expect(screen.getByTestId('group-outside-sites')).toBeTruthy();
    expect(screen.getByTestId('group-summary-error').textContent).not.toContain('Could not count');
    fail = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('group-summary-error')).toBeNull());
    // The server's answer is not read again for it.
    expect(fetchMock.mock.calls.filter(([url]) => url === PREVIEW_URL)).toHaveLength(1);
  });

  it('reads both again with one press when the number and a member list failed', async () => {
    const onSummary = vi.fn();
    installFetch();
    const base = fetchMock.getMockImplementation()!;
    let fail = true;
    fetchMock.mockImplementation(async (url, init) =>
      fail && url !== '/device-groups' ? respond({ error: 'boom' }, 500) : base(url, init));
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    const retry = await screen.findByTestId('group-summary-retry');
    fail = false;
    fireEvent.click(retry);
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ status: 'ready', uniqueDevices: 2 }));
  });

  it('reads a failed group again when it was not ticked during the retry', async () => {
    const onSummary = vi.fn();
    installFetch();
    const base = fetchMock.getMockImplementation()!;
    let fail = true;
    fetchMock.mockImplementation(async (url, init) =>
      fail && /^\/device-groups\/.+\/devices$/.test(url) ? respond({ error: 'boom' }, 500) : base(url, init));
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    fireEvent.click(screen.getByTestId('group-checkbox-g-dyn'));
    await screen.findByTestId('group-summary-error');
    fireEvent.click(screen.getByTestId('group-checkbox-g-dyn'));
    const retry = await screen.findByTestId('group-summary-retry');
    fail = false;
    fireEvent.click(retry);
    await waitFor(() => expect(lastSummary(onSummary).compatibleDevices).toBe(1));
    fireEvent.click(screen.getByTestId('group-checkbox-g-dyn'));
    await waitFor(() => expect(lastSummary(onSummary)).toMatchObject({ status: 'ready', uniqueDevices: 4, compatibleDevices: 3 }));
  });

  it('says how many devices are at sites without access', async () => {
    installFetch({ preview: { outsideSites: 3 } });
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    expect((await screen.findByTestId('group-outside-sites')).textContent)
      .toBe('3 devices in these groups are at sites you have no access to. They are left out.');
  });

  it('says nothing about sites when no device is left out for one', async () => {
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-static'));
    await screen.findByTestId('group-summary');
    expect(screen.queryByTestId('group-outside-sites')).toBeNull();
  });

  it('shows an error with retry when the group list fails to load', async () => {
    installFetch({ listStatus: 500 });
    render(<Harness />);
    expect(await screen.findByTestId('group-list-error')).toBeTruthy();
  });
});

describe('GroupTargetPicker partner groups', () => {
  const partnerGroup = {
    id: 'g-partner', name: 'All workstations', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 9,
    siteId: null, orgId: null, ownerScope: 'partner',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authState.user = null;
    authState.tokens = null;
    authState.ambientOrgId = null;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/device-groups?ownerScope=all') return respond({ data: [...groups, partnerGroup] });
      if (url.startsWith('/device-groups?') || url === '/device-groups') return respond({ data: groups });
      return respond({ data: [], total: 0 });
    });
  });

  it('lists the partner\'s groups, marked All orgs, for a partner-wide partner user in the all-organizations view', async () => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('partner');
    render(<Harness />);

    expect(await screen.findByText('All workstations')).toBeTruthy();
    // No orgId: each row's device count covers every organization.
    expect(fetchMock.mock.calls[0]).toEqual(['/device-groups?ownerScope=all', { skipOrgIdInjection: true }]);
    expect(screen.getByTestId('group-owner-badge-g-partner')).toBeTruthy();
    expect(screen.queryByTestId('group-owner-badge-g-static')).toBeNull();
    fireEvent.click(screen.getByTestId('group-checkbox-g-partner'));
    expect((screen.getByTestId('group-checkbox-g-partner') as HTMLInputElement).checked).toBe(true);
  });

  it('gives the owner of each chosen group', async () => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('partner');
    fetchMock.mockImplementation(async (url: string) => url === '/device-groups?ownerScope=all'
      ? respond({ data: [{ ...groups[0], orgId: 'org-1', ownerScope: 'organization' }, { ...groups[1], orgId: 'org-2', ownerScope: 'organization' }, partnerGroup] })
      : respond({ data: [], total: 0 }));
    const onSummary = vi.fn();
    render(<Harness onSummary={onSummary} />);
    fireEvent.click(await screen.findByTestId('group-checkbox-g-partner'));
    fireEvent.click(screen.getByTestId('group-checkbox-g-static'));
    // Known from the list, so at once and also when the number cannot be read.
    expect((onSummary.mock.calls.at(-1)![0] as GroupSelectionSummary).groups).toEqual([
      { id: 'g-partner', name: 'All workstations', orgId: null, partnerWide: true, ownerLabel: 'All orgs' },
      { id: 'g-static', name: 'Front desk', orgId: 'org-1', partnerWide: false, ownerLabel: 'Unknown organization' },
    ]);
  });

  it('makes the plain organization request when an organization is selected in the header', async () => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('partner');
    authState.ambientOrgId = '22222222-2222-4222-8222-222222222222';
    render(<Harness />);

    expect(await screen.findByText('Front desk')).toBeTruthy();
    expect(fetchMock.mock.calls[0]).toEqual(['/device-groups']);
    expect(screen.queryByText('All workstations')).toBeNull();
  });

  it('keeps the organization\'s groups only when an organization is pinned', async () => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('partner');
    render(<Harness orgId="11111111-1111-4111-8111-111111111111" />);

    expect(await screen.findByText('Front desk')).toBeTruthy();
    expect(fetchMock.mock.calls[0]![0]).toBe('/device-groups?orgId=11111111-1111-4111-8111-111111111111');
    expect(screen.queryByText('All workstations')).toBeNull();
  });

  it('does not ask for partner groups for a user without partner-wide access', async () => {
    authState.user = { canManagePartnerWide: false };
    authState.tokens = tokenWithScope('partner');
    render(<Harness />);

    expect(await screen.findByText('Front desk')).toBeTruthy();
    expect(fetchMock.mock.calls[0]).toEqual(['/device-groups']);
    expect(screen.queryByText('All workstations')).toBeNull();
  });

  it('does not ask for partner groups for a system-scope user', async () => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('system');
    render(<Harness />);

    expect(await screen.findByText('Front desk')).toBeTruthy();
    expect(fetchMock.mock.calls[0]).toEqual(['/device-groups']);
    expect(screen.queryByText('All workstations')).toBeNull();
  });

  const HINT = 'Groups of all organizations appear when the header shows All organizations.';
  const ORG = '22222222-2222-4222-8222-222222222222';

  it.each([
    ['its groups', groups],
    ['no group', []],
  ])('says where the other groups are when the header shows an organization with %s', async (_name, rows) => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('partner');
    authState.ambientOrgId = ORG;
    fetchMock.mockImplementation(async () => respond({ data: rows }));
    render(<Harness />);
    expect(await screen.findByText(HINT)).toBeTruthy();
  });

  it.each([
    ['the header shows all organizations', { canManagePartnerWide: true }, 'partner', null, undefined],
    ['the run belongs to one organization', { canManagePartnerWide: true }, 'partner', ORG, ORG],
    ['the person has no access to all organizations', { canManagePartnerWide: false }, 'partner', ORG, undefined],
    ['the person belongs to one organization', null, 'organization', ORG, undefined],
  ] as const)('does not say so when %s', async (_name, user, scope, ambientOrgId, orgId) => {
    authState.user = user;
    authState.tokens = tokenWithScope(scope);
    authState.ambientOrgId = ambientOrgId;
    render(<Harness orgId={orgId} />);
    expect(await screen.findByText('Front desk')).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('does not say so beside a list that could not be read', async () => {
    authState.user = { canManagePartnerWide: true };
    authState.tokens = tokenWithScope('partner');
    authState.ambientOrgId = ORG;
    fetchMock.mockImplementation(async () => respond({}, 500));
    render(<Harness />);
    await screen.findByTestId('group-list-error');
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

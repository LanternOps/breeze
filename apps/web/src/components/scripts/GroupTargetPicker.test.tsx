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
  fetchWithAuth: vi.fn(),
  getAmbientOrgId: () => authState.ambientOrgId,
  useAuthStore: (selector: (state: typeof authState) => unknown) => selector(authState),
}));

/** An access token carrying `scope` (unsigned: the client only decodes it). */
const tokenWithScope = (scope: 'partner' | 'system' | 'organization') =>
  ({ accessToken: `x.${btoa(JSON.stringify({ scope, partnerId: scope === 'partner' ? 'p-1' : null, orgId: null }))}.y` });

const fetchMock = vi.mocked(fetchWithAuth);

const groups = [
  { id: 'g-static', name: 'Front desk', type: 'static', filterFieldsUsed: [], deviceCount: 2, siteId: null },
  { id: 'g-dyn', name: 'Windows servers', type: 'dynamic', filterFieldsUsed: ['osType'], deviceCount: 3, siteId: null },
  { id: 'g-refused', name: 'Named hosts', type: 'dynamic', filterFieldsUsed: ['hostname'], deviceCount: 1, siteId: null },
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

function installFetch(overrides: { listStatus?: number } = {}) {
  fetchMock.mockImplementation(async (url: string) => {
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

  it('disables a refused group and shows the reason, so it cannot be selected', async () => {
    render(<Harness />);
    const box = (await screen.findByTestId('group-checkbox-g-refused')) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    const reason = screen.getByTestId('group-refused-g-refused');
    expect(reason.textContent).toContain('hostname');
    fireEvent.click(box);
    // Never selected, so its members were never even requested.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('g-refused'))).toBe(false);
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
    fetchMock.mockImplementation(async (url: string) => {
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

  it('keeps an already-selected group toggleable even if it is refused', async () => {
    function Preselected() {
      const [selected, setSelected] = useState<string[]>(['g-refused']);
      return (
        <GroupTargetPicker scriptOsTypes={['windows']} selectedIds={selected} onSelectedIdsChange={setSelected} />
      );
    }
    render(<Preselected />);
    const box = (await screen.findByTestId('group-checkbox-g-refused')) as HTMLInputElement;
    expect(box.disabled).toBe(false);
    fireEvent.click(box);
    expect(box.checked).toBe(false);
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
});

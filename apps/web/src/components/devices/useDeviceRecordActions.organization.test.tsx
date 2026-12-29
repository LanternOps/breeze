/** The actions of a device's menu ask for the device's organization, whatever the header stands on. */
import '@/lib/i18n';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { navigateTo } from '@/lib/navigation';
import type { Device } from './deviceTypes';
import type { Script, ScriptRunAsSelection } from './ScriptPickerModal';
import { useDeviceRecordActions } from './useDeviceRecordActions';

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft'), loginPathWithNext: () => '/login' }));
const picker = vi.hoisted(() => ({ select: undefined as ((script: unknown, runAs: unknown) => unknown) | undefined }));
vi.mock('./ScriptPickerModal', () => ({
  default: (props: { onSelect: (script: Script, runAs: ScriptRunAsSelection) => unknown }) => {
    picker.select = props.onSelect as never;
    return null;
  },
}));

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ORG = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG = '33333333-3333-4333-8333-333333333333';
const device = {
  id: DEVICE_ID, hostname: 'edge-01', displayName: 'Edge 01', os: 'windows', status: 'online',
  orgId: DEVICE_ORG, orgName: 'Device Org', siteId: 'site-1', siteName: 'HQ',
} as unknown as Device;

let sent: Array<{ path: string; orgId: string | null }>;
let actions: ReturnType<typeof useDeviceRecordActions>;
function Host() {
  actions = useDeviceRecordActions({ deviceId: DEVICE_ID, device, reload: vi.fn(), onRemoved: vi.fn() });
  return <>{actions.dialogs}</>;
}
const askedFor = (path: string) => sent.filter((r) => r.path === path).map((r) => r.orgId);

beforeEach(() => {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    sent.push({ path, orgId: url.searchParams.get('orgId') });
    return new Response(JSON.stringify({ data: [], targets: [], cleaned: 0, uninstallDrainWindowHours: 24 }), { status: 200 });
  }));
  useAuthStore.setState({
    user: { id: 'user-1' } as never, tokens: { accessToken: 'token', expiresInSeconds: 3600 } as never,
    isAuthenticated: true, isLoading: false,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([['another organization', OTHER_ORG], ['All organizations', null]])('with %s in the header', (_name, header) => {
  beforeEach(() => {
    useOrgStore.setState({ currentOrgId: header, allOrgs: header === null, organizationsLoaded: true, error: null });
    render(<Host />);
  });

  it('picks software in a dialog over the page, in the organization of the device', async () => {
    await act(async () => { await actions.handleAction('deploy-software', device); });
    expect(await screen.findByTestId('deploy-to-device-advanced')).toHaveAttribute('href', `/software#deploy=${DEVICE_ID}&org=${DEVICE_ORG}`);
    expect(navigateTo).not.toHaveBeenCalled();
    await waitFor(() => expect(askedFor('/software/catalog')).toEqual([DEVICE_ORG]));
  });

  it('clears its sessions, runs a script and reads the removal window there', async () => {
    await act(async () => { await actions.handleAction('clear-sessions', device); });
    expect(askedFor('/remote/sessions/stale')).toEqual([DEVICE_ORG]);
    await act(async () => { await picker.select!({ id: 'script-1', name: 'Cleanup' }, 'system'); });
    expect(askedFor('/scripts/script-1/execute')).toEqual([DEVICE_ORG]);
    await act(async () => { await actions.handleAction('decommission', device); });
    await waitFor(() => expect(askedFor('/devices/removal-config')).toEqual([DEVICE_ORG]));
  });

  it('reads the sites and the policies of the move in the organization they belong to', async () => {
    await act(async () => { await actions.handleAction('change-site', device); });
    await waitFor(() => expect(askedFor('/orgs/sites')).toEqual([DEVICE_ORG]));
    await act(async () => { await actions.handleAction('move-org', device); });
    await waitFor(() => expect(askedFor('/configuration-policies/assignments/target')).toEqual([DEVICE_ORG]));
  });
});

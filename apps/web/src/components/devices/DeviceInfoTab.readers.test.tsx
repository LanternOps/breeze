// The Details tab for a person who may read a device and not change it: every
// value, and none of the controls whose routes ask for `devices:write`.
import '@/lib/i18n';

import { act, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Permission } from '../../stores/auth';

import DeviceInfoTab from './DeviceInfoTab';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./time/DeviceTimeSection', () => ({ default: () => null }));

const ID = '11111111-1111-1111-1111-111111111111';
const READ: Permission[] = [{ resource: 'devices', action: 'read' }];
const WRITE: Permission[] = [...READ, { resource: 'devices', action: 'write' }];

const signIn = (permissions: Permission[] | undefined) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true, permissions } as never });

const warranty = {
  id: 'w1', deviceId: ID, manufacturer: 'dell', serialNumber: 'ABC', status: 'active', warrantyStartDate: null,
  warrantyEndDate: '2030-01-31', entitlements: [], dataSource: 'provider', lastSyncAt: '2026-06-20T00:00:00.000Z', lastSyncError: null,
};

function serve(ownWarranty: typeof warranty | null = warranty) {
  vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
    const url = String(input);
    if (url === `/devices/${ID}`) {
      return Response.json({
        id: ID, hostname: 'edge-01', displayName: 'Front desk', osType: 'windows', status: 'online', tags: ['lab'],
        deviceRole: 'server', deviceRoleSource: 'manual', deviceFunction: 'file_server', deviceFunctionSource: 'manual',
        purchaseDate: '2024-03-05', purchaseDateSource: 'manual', customFields: { rack: 'R12' },
      });
    }
    if (url === `/devices/${ID}/warranty`) return Response.json({ warranty: ownWarranty });
    if (url.startsWith('/custom-fields')) {
      return Response.json({ data: [{ id: 'f1', name: 'Rack label', fieldKey: 'rack', type: 'text', options: null, required: false, defaultValue: null, deviceTypes: null }] });
    }
    return Response.json({}, { status: 404 });
  });
}

const CONTROLS = ['Edit display name', 'Change role', 'Change function', 'Edit tags', 'Edit purchase date', 'Edit: Rack label', 'Refresh'];
const offered = () => CONTROLS.filter((name) => screen.queryByRole('button', { name }) !== null);

async function open() {
  const view = render(<DeviceInfoTab deviceId={ID} />);
  await screen.findByTestId('device-custom-field-value-rack');
  await screen.findByText(/Jan 31, 2030/);
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  serve();
});

describe('the Details tab by permission', () => {
  it('offers every control to a person with devices:write', async () => {
    signIn(WRITE);
    await open();
    expect(offered()).toEqual(CONTROLS);
  });

  it('shows a reader the values and no control to change them', async () => {
    signIn(READ);
    const { container } = await open();
    expect(offered()).toEqual([]);
    expect(within(container).queryAllByRole('button')).toEqual([]);
    for (const value of ['Front desk', 'lab', 'R12', /Mar 5, 2024/]) expect(screen.getByText(value)).toBeInTheDocument();
  });

  it('offers nothing while the permissions are not known, and all of it once they are', async () => {
    signIn(undefined);
    await open();
    expect(offered()).toEqual([]);
    act(() => signIn(WRITE));
    expect(offered()).toEqual(CONTROLS);
  });

  it('offers to look up a missing warranty only with devices:write', async () => {
    serve(null);
    signIn(READ);
    render(<DeviceInfoTab deviceId={ID} />);
    const empty = await screen.findByTestId('device-warranty-empty');
    expect(empty).toHaveTextContent(/^No warranty on file$/);
    expect(within(empty).queryByRole('button')).toBeNull();
    act(() => signIn(WRITE));
    await waitFor(() => expect(within(empty).getByRole('button')).toBeInTheDocument());
  });
});

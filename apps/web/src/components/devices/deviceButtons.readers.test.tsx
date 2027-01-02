// Buttons of the device page whose routes ask for more than devices:read.
import '@/lib/i18n';

import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceLinkedProfilesTab from './DeviceLinkedProfilesTab';
import PossibleReplacementBanner from './PossibleReplacementBanner';
import DeviceTimeSection from './time/DeviceTimeSection';
import { view as timeView } from './time/fixtures';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./LinkedProfilesList', () => ({ LinkedProfilesList: () => <p>the members</p> }));

/** Signs a person in with `devices:read` and these further rights on devices; without any, their rights are not known yet. */
const signIn = (...actions: string[]) =>
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true,
      permissions: actions.length ? actions.map((action) => ({ resource: 'devices', action })) : undefined,
    } as never,
  });

const member = (deviceId: string) => ({
  deviceId, hostname: deviceId, displayName: null, osType: 'windows', osVersion: '11', agentVersion: '1', status: 'online', lastSeenAt: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/devices/d1/link-group') {
      return Response.json({ group: { id: 'g1', name: 'Bench', kind: 'multiboot' }, members: [member('d1'), member('d2')] });
    }
    if (url === '/devices/old-1') return Response.json({ id: 'old-1', hostname: 'old-laptop', displayName: null, status: 'offline' });
    if (url === '/devices/d1/time-status') return Response.json(timeView());
    return Response.json({}, { status: 404 });
  });
});

describe('the linked profiles by permission', () => {
  const offered = () => ['linked-profiles-edit-name', 'linked-profiles-add', 'linked-profiles-unlink-self', 'linked-profiles-dissolve']
    .filter((id) => screen.queryByTestId(id) !== null);

  it.each([
    ['a reader', ['read'], []],
    ['a person who may change devices', ['read', 'write'], ['linked-profiles-edit-name', 'linked-profiles-add', 'linked-profiles-unlink-self']],
    ['a person who may also remove them', ['read', 'write', 'delete'],
      ['linked-profiles-edit-name', 'linked-profiles-add', 'linked-profiles-unlink-self', 'linked-profiles-dissolve']],
  ])('%s', async (_who, actions, buttons) => {
    signIn(...actions);
    render(<DeviceLinkedProfilesTab deviceId="d1" />);
    expect(await screen.findByText('the members')).toBeInTheDocument();
    expect(offered()).toEqual(buttons);
  });
});

describe('the banner of a possible replacement by permission', () => {
  it.each([
    ['not to a person who may only change devices', ['read', 'write', 'execute'], false],
    ['to a person who may remove devices', ['read', 'delete'], true],
  ])('offers to remove the old device %s', async (_who, actions, offered) => {
    signIn(...actions);
    render(<PossibleReplacementBanner possibleReplacementOfDeviceId="old-1" />);
    expect(await screen.findByText(/old-laptop/)).toBeInTheDocument();
    expect(screen.getByTestId('possible-replacement-link')).toBeInTheDocument();
    expect(screen.queryByTestId('possible-replacement-decommission') !== null).toBe(offered);
  });
});

it('the time section says that a permission is missing only once that is known', async () => {
  signIn();
  render(<DeviceTimeSection deviceId="d1" />);
  await screen.findByTestId('time-facts');
  expect(screen.queryByTestId('time-needs-permission')).toBeNull();
  act(() => signIn('read'));
  expect(screen.getByTestId('time-needs-permission')).toBeInTheDocument();
});

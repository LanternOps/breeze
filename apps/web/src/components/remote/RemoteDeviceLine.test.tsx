import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { useAuthStore } from '@/stores/auth';
import { RemoteDeviceLine } from './RemoteDeviceLine';

const signIn = (scope: 'partner' | 'organization' | null, ...read: string[]) =>
  useAuthStore.setState({
    tokens: scope === null ? null : { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x`, expiresInSeconds: 900 },
    user: {
      id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true,
      permissions: read.map((resource) => ({ resource, action: 'read' })),
    },
  } as never);
const links = () => screen.queryAllByRole('link').map((link) => link.getAttribute('href'));

describe('the line over a remote page', () => {
  beforeEach(() => signIn('partner', 'devices', 'organizations'));
  const line = () => render(<RemoteDeviceLine deviceId="d1" displayName="Front desk" hostname="edge-01" orgId="o1" orgName="Example" />);

  it('links the device and its organization for a person who may open them', () => {
    line();
    expect(links()).toEqual(['/devices/d1', '/organizations/o1']);
  });

  it.each([
    ['a person of one organization', () => signIn('organization', 'devices', 'organizations'), ['/devices/d1']],
    ['a person without organizations:read', () => signIn('partner', 'devices'), ['/devices/d1']],
    ['a person without devices:read', () => signIn('partner', 'organizations'), ['/organizations/o1']],
  ])('shows %s the other name as text', (_who, signInAs, expected) => {
    signInAs();
    line();
    expect(links()).toEqual(expected);
    expect(screen.getByTestId('remote-device-line')).toHaveTextContent('Front deskedge-01·Example');
  });

  it('has no link to the organization while the session is not read yet', () => {
    signIn(null, 'devices', 'organizations');
    line();
    expect(links()).toEqual(['/devices/d1']);
    act(() => signIn('partner', 'devices', 'organizations'));
    expect(links()).toEqual(['/devices/d1', '/organizations/o1']);
  });
});
